// ===== Cutebot + BLE UART Control (per-wheel hex speeds + ms durations + GO + ID) =====
//
// Command format (semicolon-delimited): ;SEQ,OP,ARG1,ARG2;
//
// ARG1 (speed): hex 00..FF  (high nibble = LEFT, low nibble = RIGHT) → internally scaled 0..100
// ARG2 (duration): decimal milliseconds
//
// Supported opcodes:
//   GO : timed drive using per-wheel speeds; shows dynamic arrow; blocks with basic.pause(ms)
//   BK : backward  (uses per-wheel speeds negated), runs for ARG2 ms
//   TL : turn left (left neg, right pos), runs for ARG2 ms
//   TR : turn right(left pos, right neg), runs for ARG2 ms
//   SP : hard stop; dummy args
//   HL : headlights (RGB or on/off)
//   BZ : buzzer (freq_hi, freq_lo, dur*10ms)
//   EC : echo/no-op (ignored)
//   ID : send identity: "#ID,NAME\n" where NAME is the 5-letter micro:bit name
//
// Telemetry (newline-terminated):
//   #TRK,<n>\n  — tracking state (0..3) at startup and after each motion/stop
//   #ID,NAME\n  — micro:bit identity (on startup, A+B, and ID opcode)
//   #ERROR,<t>\n
//
// Notes:
// - `MV` opcode removed (use `GO`).
// - Only essential telemetry is emitted.
//

bluetooth.startUartService()

const DELIM = ";" // command delimiter

// Cutebot line tracking sensors (active-low)
const TRACK_RIGHT = DigitalPin.P13
const TRACK_LEFT = DigitalPin.P14

// Parsed command structure
interface Cmd { s: number; o: string; a: number; b: number; c: number }

// ===========================================================
//  UI HELPERS
// ===========================================================

function showWait() { basic.showIcon(IconNames.SmallDiamond) }
function showStopBrief() { basic.showIcon(IconNames.No); basic.pause(150); showWait() }

// -------- Identity helpers --------
/** Get the 5-letter micro:bit name. Falls back to a deterministic 5-letter string if needed. */
function getIdentityName(): string {
    // Preferred: built-in name (typically 5 letters)
    let nm = ""
    try { nm = control.deviceName() } catch (e) { }
    if (nm) {
        // If string contains more than 5 chars (some targets), take the last 5
        if (nm.length >= 5) return nm.substr(nm.length - 5)
        return nm
    }
    // Fallback: derive 5 letters from serial number
    const alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
    let x = control.deviceSerialNumber() & 0x7fffffff
    let out = ""
    for (let i = 0; i < 5; i++) {
        out = alpha.charAt(x % 26) + out
        x = Math.idiv(x, 26)
    }
    return out
}

/** Show device identity on the LED matrix. */
function showIdentity() {
    basic.showString(getIdentityName())
    showWait()
}

/** Send identity over BLE as "#ID,NAME\n". */
function sendIdentity() {
    bluetooth.uartWriteString("#ID," + getIdentityName() + "\n")
}

// ===========================================================
//  TRACKING TELEMETRY
// ===========================================================

function readTracking(): number {
    const r = pins.digitalReadPin(TRACK_RIGHT) == 0 ? 1 : 0
    const l = pins.digitalReadPin(TRACK_LEFT) == 0 ? 2 : 0
    return r | l
}

function sendTracking() { bluetooth.uartWriteString("#TRK," + readTracking() + "\n") }
function sendError(msg: string) { bluetooth.uartWriteString("#ERROR," + msg + "\n") }

// ===========================================================
//  UTILITIES
// ===========================================================

/** Removes control chars and stray ';', trims whitespace. */
function sanitize(raw: string): string {
    if (!raw) return ""
    let out = ""
    for (let i = 0; i < raw.length; i++) {
        const code = raw.charCodeAt(i)
        const ch = raw.charAt(i)
        if (code < 32) continue
        if (ch == ";") continue
        out += ch
    }
    return out.trim()
}

/**
 * Parse a line into Cmd:
 *  - SEQ hex (ignored by runtime)
 *  - OP  string
 *  - ARG1 hex (00..FF), ARG2 decimal (ms), optional ARG3 decimal
 * Example: ";01,GO,8C,1000;"
 */
function parseLine(line: string): Cmd {
    const clean = sanitize(line)
    if (!clean || clean.length < 2) return null
    let s = clean
    if (s.charAt(0) == ";") s = s.substr(1)
    const parts = s.split(",")
    if (parts.length < 2) return null

    let seqNum = 0
    if (parts[0]) {
        const tmp = parseInt(parts[0], 16)
        if (!isNaN(tmp)) seqNum = tmp & 0xFF
    }

    const op = (parts[1] || "").trim().toUpperCase()
    if (!op) return null

    const a = parts.length > 2 ? (parseInt(parts[2].trim(), 16) & 0xFF) : 0
    const b = parts.length > 3 ? parseInt(parts[3].trim(), 10) : 0
    const c = parts.length > 4 ? parseInt(parts[4].trim(), 10) : 0

    return { s: seqNum, o: op, a: a, b: b, c: c }
}

function hardStop() {
    cuteBot.motors(0, 0)
    try { cuteBot.stopcar() } catch (e) { }
    showStopBrief()
}

/** Converts hex byte (00..FF) → left/right speeds (0..100). */
function splitSpeeds(byteVal: number): { l: number, r: number } {
    const leftNib = (byteVal >> 4) & 0xF
    const rightNib = byteVal & 0xF
    const scale = (n: number) => Math.idiv(n * 100, 15)
    return { l: scale(leftNib), r: scale(rightNib) }
}

/** Choose an arrow icon for the given wheel speeds. */
function arrowForSpeeds(left: number, right: number): ArrowNames {
    const TH = 10
    if (left >= 0 && right >= 0) {
        if (Math.abs(left - right) <= TH) return ArrowNames.South
        return left > right ? ArrowNames.West : ArrowNames.East
    }
    if (left <= 0 && right <= 0) {
        if (Math.abs(left - right) <= TH) return ArrowNames.North
        return left < right ? ArrowNames.West : ArrowNames.East
    }
    if (left > 0 && right == 0) return ArrowNames.West
    if (right > 0 && left == 0) return ArrowNames.East
    if (left < 0 && right == 0) return ArrowNames.West
    if (right < 0 && left == 0) return ArrowNames.East
    return ArrowNames.South
}

/** Drive for ms with left/right speeds, show arrow, then stop & #TRK. */
function driveFor(left: number, right: number, ms: number, arrow: ArrowNames) {
    if (ms <= 0) { hardStop(); sendTracking(); return }
    basic.showArrow(arrow)
    cuteBot.motors(left, right)
    basic.pause(ms)
    hardStop()
    sendTracking()
}

// ===========================================================
//  COMMAND EXECUTION
// ===========================================================

function runNow(cmd: Cmd) {
    switch (cmd.o) {
        // GO — forward/bias drive using per-wheel speeds for ARG2 ms
        case "GO": {
            const sp = splitSpeeds(cmd.a)
            if (cmd.b <= 0) { hardStop(); sendError("GO_INVALID_ARGS"); break }
            if (sp.l == 0 && sp.r == 0) { showWait(); break }
            const arrow = arrowForSpeeds(sp.l, sp.r)
            driveFor(sp.l, sp.r, cmd.b, arrow)
            break
        }

        // Backward
        case "BK": {
            const sp = splitSpeeds(cmd.a)
            driveFor(-sp.l, -sp.r, cmd.b, ArrowNames.North)
            break
        }

        // Turn Left
        case "TL": {
            const sp = splitSpeeds(cmd.a)
            driveFor(-sp.l, sp.r, cmd.b, ArrowNames.East)
            break
        }

        // Turn Right
        case "TR": {
            const sp = splitSpeeds(cmd.a)
            driveFor(sp.l, -sp.r, cmd.b, ArrowNames.West)
            break
        }

        // Hard Stop
        case "SP":
            hardStop()
            sendTracking()
            break

        // Identity
        case "ID":
            sendIdentity()
            break

        // Headlights
        case "HL": {
            let color: number
            if (cmd.b > 0 || cmd.c > 0)
                color = ((cmd.a & 0xFF) << 16) | ((cmd.b & 0xFF) << 8) | (cmd.c & 0xFF)
            else
                color = cmd.a ? 0xFFFFFF : 0x000000
            cuteBot.colorLight(cuteBot.RGBLights.ALL, color)
            break
        }

        // Buzzer
        case "BZ": {
            const freq = ((cmd.a & 0xFF) << 8) | (cmd.b & 0xFF)
            let dur = (cmd.c & 0xFF) * 10
            if (dur <= 0) dur = 100
            const f = Math.max(100, Math.min(5000, freq))
            music.playTone(f, dur)
            break
        }

        // Echo/no-op
        case "EC":
            break

        default:
            sendError("UNKNOWN_OP_" + cmd.o)
            return
    }
}

// ===========================================================
//  BLUETOOTH UART HANDLER
// ===========================================================

bluetooth.onUartDataReceived(DELIM, function () {
    const raw = bluetooth.uartReadUntil(DELIM) || ""
    if (raw.trim().length == 0) return
    const cmd = parseLine(raw)
    if (!cmd) { sendError("PARSE_FAIL"); return }
    runNow(cmd)
})

// ===========================================================
//  STARTUP & ID ON DEMAND
// ===========================================================

showIdentity()   // show 5-letter name on LEDs at boot/reset
sendIdentity()   // and send "#ID,NAME" over BLE
sendTracking()   // then initial tracking telemetry

input.onButtonPressed(Button.AB, function () {
    showIdentity()
    sendIdentity()
})