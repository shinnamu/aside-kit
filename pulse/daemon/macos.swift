import Foundation
import AppKit
import CoreGraphics
import CoreWLAN
import IOKit
import IOKit.ps
import IOKit.pwr_mgt
import ObjectiveC
import SystemConfiguration
import WebKit
import notify

func jsonEscape(_ value: String) -> String {
    var out = ""
    for scalar in value.unicodeScalars {
        switch scalar {
        case "\\": out += "\\\\"
        case "\"": out += "\\\""
        case "\n": out += "\\n"
        case "\r": out += "\\r"
        case "\t": out += "\\t"
        default: out.unicodeScalars.append(scalar)
        }
    }
    return out
}

func printJson(_ pairs: [(String, String)]) {
    let body = pairs.map { "\"\($0.0)\":\($0.1)" }.joined(separator: ",")
    print("{\(body)}")
}

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(1)
}

func lidClosed() -> Bool {
    let service = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOPMrootDomain"))
    if service == 0 { return false }
    defer { IOObjectRelease(service) }
    let value = IORegistryEntryCreateCFProperty(service, "AppleClamshellState" as CFString, kCFAllocatorDefault, 0)?.takeRetainedValue()
    return (value as? NSNumber)?.boolValue ?? false
}

func onlineDisplayIDs() -> [CGDirectDisplayID] {
    var count: UInt32 = 0
    guard CGGetOnlineDisplayList(0, nil, &count) == .success, count > 0 else { return [] }
    var displays = [CGDirectDisplayID](repeating: 0, count: Int(count))
    guard CGGetOnlineDisplayList(count, &displays, &count) == .success else { return [] }
    return Array(displays.prefix(Int(count)))
}

func builtinDisplayID() -> CGDirectDisplayID? {
    return onlineDisplayIDs().first { CGDisplayIsBuiltin($0) != 0 }
}

func externalDisplay() -> Bool {
    return onlineDisplayIDs().contains { CGDisplayIsBuiltin($0) == 0 }
}

func idleSeconds() -> Double {
    let service = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOHIDSystem"))
    if service == 0 { return 0 }
    defer { IOObjectRelease(service) }
    let value = IORegistryEntryCreateCFProperty(service, "HIDIdleTime" as CFString, kCFAllocatorDefault, 0)?.takeRetainedValue()
    if let ns = value as? NSNumber { return ns.doubleValue / 1_000_000_000.0 }
    return 0
}

func powerInfo() {
    printJson([
        ("lidClosed", lidClosed() ? "true" : "false"),
        ("externalDisplay", externalDisplay() ? "true" : "false"),
        ("idleSeconds", String(format: "%.3f", idleSeconds()))
    ])
}

func stateFileUrl(in stateDir: URL? = nil) -> URL {
    let base = stateDir ?? URL(fileURLWithPath: CommandLine.arguments[0]).resolvingSymlinksInPath().deletingLastPathComponent()
    return base.appendingPathComponent("pulse-macos-brightness.json")
}

typealias GetBrightnessFn = @convention(c) (CGDirectDisplayID, UnsafeMutablePointer<Float>) -> Int32
typealias SetBrightnessFn = @convention(c) (CGDirectDisplayID, Float) -> Int32

func displayServices() -> (get: GetBrightnessFn, set: SetBrightnessFn, setSmooth: SetBrightnessFn?)? {
    guard let handle = dlopen("/System/Library/PrivateFrameworks/DisplayServices.framework/DisplayServices", RTLD_NOW) else { return nil }
    guard let getSym = dlsym(handle, "DisplayServicesGetBrightness"), let setSym = dlsym(handle, "DisplayServicesSetBrightness") else { return nil }
    let smoothSym = dlsym(handle, "DisplayServicesSetBrightnessSmooth")
    return (
        unsafeBitCast(getSym, to: GetBrightnessFn.self),
        unsafeBitCast(setSym, to: SetBrightnessFn.self),
        smoothSym.map { unsafeBitCast($0, to: SetBrightnessFn.self) }
    )
}

func readBrightness() -> Float? {
    guard let id = builtinDisplayID(), let services = displayServices() else { return nil }
    var value: Float = 0
    guard services.get(id, &value) == 0 else { return nil }
    return value
}

func writeBrightness(_ value: Float, smooth: Bool = true) -> Bool {
    guard let id = builtinDisplayID(), let services = displayServices() else { return false }
    let clamped = max(Float(0.0), min(Float(1.0), value))
    if smooth, let setSmooth = services.setSmooth, setSmooth(id, clamped) == 0 {
        return true
    }
    return services.set(id, clamped) == 0
}

func readSavedBrightness(at url: URL) -> Float? {
    guard let data = try? Data(contentsOf: url),
          let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let num = object["brightness"] as? NSNumber else { return nil }
    let v = num.floatValue
    guard v.isFinite, v > 0.001, v <= 1.0 else { return nil }
    return v
}

func savePositiveBrightness(_ current: Float, to url: URL) {
    guard current.isFinite, current > 0.001, current <= 1.0 else { return }
    if readSavedBrightness(at: url) != nil { return }
    let text = String(format: "{\"brightness\":%.4f}\n", current)
    try? text.write(to: url, atomically: true, encoding: .utf8)
}

func restoreSavedBrightness(at url: URL, smooth: Bool = true) -> Bool {
    let saved = readSavedBrightness(at: url)
    let current = readBrightness()
    var restored = false
    if let target = saved {
        if let cur = current, cur >= target || cur > 0.12 {
            restored = true
        } else {
            restored = writeBrightness(target, smooth: smooth)
        }
    } else if let cur = current, cur > 0.05 {
        restored = true
    } else if let cur = current, cur <= 0.001 {
        restored = writeBrightness(0.5, smooth: smooth)
    }
    if restored || saved == nil {
        try? FileManager.default.removeItem(at: url)
    }
    return restored
}

func dim() {
    guard let current = readBrightness() else { fail("brightness unavailable") }
    let url = stateFileUrl()
    savePositiveBrightness(current, to: url)
    guard writeBrightness(0.0, smooth: true) else { fail("brightness unavailable") }
    printJson([("ok", "true"), ("dimmed", "true")])
}

func undim() {
    let url = stateFileUrl()
    let restored = restoreSavedBrightness(at: url, smooth: true)
    printJson([("ok", restored ? "true" : "false"), ("dimmed", "false")])
}

func mediaAssertionActive() -> Bool {
    var dictRef: Unmanaged<CFDictionary>?
    guard IOPMCopyAssertionsByProcess(&dictRef) == kIOReturnSuccess,
          let dict = dictRef?.takeRetainedValue() as? [NSNumber: [[String: Any]]] else { return false }
    for (_, list) in dict {
        for item in list {
            let type = item["AssertType"] as? String ?? ""
            guard type == "PreventUserIdleDisplaySleep" || type == "NoDisplaySleepAssertion" else { continue }
            let name = (item["AssertName"] as? String ?? "").lowercased()
            let process = (item["Process Name"] as? String ?? "").lowercased()
            if process == "caffeinate" || name == "caffeinate command-line tool" { continue }
            if process == "workmode" || name == "workmode awake" { continue }
            if process == "aside" && (name == "capturing" || name == "screen capture") { continue }
            return true
        }
    }
    return false
}

func isBatteryPowerSource() -> Bool {
    guard let info = IOPSCopyPowerSourcesInfo()?.takeRetainedValue(),
          let type = IOPSGetProvidingPowerSourceType(info)?.takeRetainedValue() as String? else {
        return false
    }
    return type == (kIOPSBatteryPowerValue as String)
}

func runToolStdout(_ path: String, _ args: [String]) -> String? {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: path)
    process.arguments = args
    let pipe = Pipe()
    process.standardOutput = pipe
    process.standardError = FileHandle.nullDevice
    do { try process.run() } catch { return nil }
    let data = pipe.fileHandleForReading.readDataToEndOfFile()
    process.waitUntilExit()
    guard process.terminationStatus == 0 else { return nil }
    return String(data: data, encoding: .utf8)
}

func readDisplaySleepMinutesFromPlist(isBattery: Bool) -> Int? {
    let url = URL(fileURLWithPath: "/Library/Preferences/com.apple.PowerManagement.plist")
    guard let data = try? Data(contentsOf: url),
          let raw = try? PropertyListSerialization.propertyList(from: data, options: [], format: nil),
          let dict = raw as? [String: Any] else { return nil }
    let key = isBattery ? "Battery Power" : "AC Power"
    if let section = dict[key] as? [String: Any],
       let val = section["Display Sleep Timer"] as? NSNumber {
        return max(0, val.intValue)
    }
    return nil
}

func readPmsetDisplaySleepMinutes(isBattery: Bool) -> Int {
    if let plistMinutes = readDisplaySleepMinutesFromPlist(isBattery: isBattery) {
        return plistMinutes
    }
    guard let out = runToolStdout("/usr/bin/pmset", ["-g", "custom"]) else { return 0 }
    let targetHeader = isBattery ? "Battery Power:" : "AC Power:"
    var inSection = false
    var fallback: Int? = nil
    for rawLine in out.split(separator: "\n", omittingEmptySubsequences: false) {
        let line = rawLine.trimmingCharacters(in: .whitespaces)
        if line.hasSuffix("Power:") {
            inSection = (line == targetHeader)
            continue
        }
        let parts = line.split(whereSeparator: { $0 == " " || $0 == "\t" })
        if parts.count >= 2, parts[0] == "displaysleep", let val = Int(parts[1]) {
            if inSection { return max(0, val) }
            if fallback == nil { fallback = max(0, val) }
        }
    }
    return fallback ?? 0
}

func sleepDisabledFromIORegistry() -> Bool? {
    let service = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOPMrootDomain"))
    if service == 0 { return nil }
    defer { IOObjectRelease(service) }
    guard let prop = IORegistryEntryCreateCFProperty(service, "SleepDisabled" as CFString, kCFAllocatorDefault, 0)?.takeRetainedValue() else {
        return nil
    }
    if let b = prop as? Bool { return b }
    if let n = prop as? NSNumber { return n.boolValue }
    return nil
}

func readPulseAwake(stateDir: URL) -> Bool {
    if let disabled = sleepDisabledFromIORegistry() {
        if disabled { return true }
    } else if let out = runToolStdout("/usr/bin/pmset", ["-g"]) {
        for rawLine in out.split(separator: "\n", omittingEmptySubsequences: false) {
            let parts = rawLine.split(whereSeparator: { $0 == " " || $0 == "\t" })
            if parts.count >= 2, parts[0] == "SleepDisabled", parts[1] == "1" {
                return true
            }
        }
    }
    let pidUrl = stateDir.appendingPathComponent("caffeinate.pid")
    if let text = try? String(contentsOf: pidUrl, encoding: .utf8),
       let pid = Int32(text.trimmingCharacters(in: .whitespacesAndNewlines)),
       pid > 0,
       kill(pid, 0) == 0 {
        return true
    }
    return false
}

final class BrightnessSupervisor {
    enum DimMode: String {
        case none
        case lid
        case idle
    }

    let stateDir: URL
    let parentPid: Int32
    let brightnessUrl: URL
    let dimmedUrl: URL
    let pidUrl: URL

    var mode: DimMode = .none
    var lastIdleSeconds: Double = 0
    var lastClosed = false
    var awakeSince = Date()
    var dimEnteredAt = Date.distantPast
    var lastIdleClampAt = Date.distantPast
    var lastEvaluateAt = Date.distantPast
    var lastPolicyPollAt = Date.distantPast
    var restoreDeadline: Date?
    var cachedAwake = false
    var cachedBattery = false
    var cachedDisplaySleepMin = 0
    var lastDisplaySleepRefresh = Date.distantPast
    var fastMode = false

    var tickTimer: Timer?
    var parentSource: DispatchSourceProcess?
    var lidPort: IONotificationPortRef?
    var lidNotifier: io_object_t = 0
    var lidRoot: io_service_t = 0
    var awakeNotifyToken: Int32 = -1
    var powerSourceRunLoopSource: CFRunLoopSource?
    var wakeObserver: NSObjectProtocol?
    var termSource: DispatchSourceSignal?
    var intSource: DispatchSourceSignal?
    var selfBox: Unmanaged<BrightnessSupervisor>?
    var activityToken: NSObjectProtocol?
    var stopped = false

    init(stateDir: URL, parentPid: Int32) {
        self.stateDir = stateDir
        self.parentPid = parentPid
        self.brightnessUrl = stateFileUrl(in: stateDir)
        self.dimmedUrl = stateDir.appendingPathComponent("dimmed.json")
        self.pidUrl = stateDir.appendingPathComponent("brightness-watch.pid")
    }

    func isoNow() -> String {
        let fmt = ISO8601DateFormatter()
        fmt.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return fmt.string(from: Date())
    }

    func dimmedFileExists() -> Bool {
        FileManager.default.fileExists(atPath: dimmedUrl.path)
    }

    func writeDimmedFile(reason: String) {
        let payload = "{\"dimmed\":true,\"reason\":\"\(reason)\",\"updatedAt\":\"\(isoNow())\"}\n"
        let tmp = stateDir.appendingPathComponent(".dimmed.tmp.\(getpid())")
        try? payload.write(to: tmp, atomically: true, encoding: .utf8)
        chmod(tmp.path, 0o600)
        _ = rename(tmp.path, dimmedUrl.path)
    }

    func removeDimmedFile() {
        try? FileManager.default.removeItem(at: dimmedUrl)
    }

    func restoreInitialMode() {
        guard let data = try? Data(contentsOf: dimmedUrl),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              obj["dimmed"] as? Bool == true else { return }
        if let reason = obj["reason"] as? String, let parsed = DimMode(rawValue: reason), parsed != .none {
            mode = parsed
        } else {
            mode = lidClosed() && !externalDisplay() ? .lid : .idle
        }
    }

    func updateActivityAssertion(active: Bool) {
        if active {
            if activityToken == nil {
                activityToken = ProcessInfo.processInfo.beginActivity(
                    options: [.userInitiatedAllowingIdleSystemSleep],
                    reason: "Aside Pulse brightness monitor"
                )
            }
        } else if let token = activityToken {
            ProcessInfo.processInfo.endActivity(token)
            activityToken = nil
        }
    }

    func scheduleNext(after interval: TimeInterval, tolerance: TimeInterval) {
        tickTimer?.invalidate()
        let clamped = max(0.05, interval)
        fastMode = clamped < 1.0
        let timer = Timer(timeInterval: clamped, repeats: false) { [weak self] _ in
            self?.tickTimer = nil
            self?.evaluate(forcePolicyRefresh: false)
        }
        timer.tolerance = max(0.0, tolerance)
        RunLoop.main.add(timer, forMode: .common)
        tickTimer = timer
    }

    func handleExternalChange() {
        DispatchQueue.main.async { [weak self] in
            self?.evaluate(forcePolicyRefresh: true)
        }
    }

    func start() {
        try? FileManager.default.createDirectory(at: stateDir, withIntermediateDirectories: true)
        try? "\(getpid())\n".write(to: pidUrl, atomically: true, encoding: .utf8)
        restoreInitialMode()
        lastClosed = lidClosed()
        awakeSince = Date()

        let box = Unmanaged.passRetained(self)
        selfBox = box

        lidRoot = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOPMrootDomain"))
        if lidRoot != 0, let port = IONotificationPortCreate(kIOMainPortDefault) {
            lidPort = port
            IONotificationPortSetDispatchQueue(port, DispatchQueue.main)
            let cb: IOServiceInterestCallback = { refcon, _, type, _ in
                guard type == 0xE0034100, let refcon else { return }
                Unmanaged<BrightnessSupervisor>.fromOpaque(refcon).takeUnretainedValue().evaluate(forcePolicyRefresh: false)
            }
            _ = IOServiceAddInterestNotification(port, lidRoot, "IOGeneralInterest", cb, box.toOpaque(), &lidNotifier)
        }

        var token: Int32 = -1
        if notify_register_dispatch("com.asidepulse.awake.changed", &token, DispatchQueue.main, { [weak self] _ in
            self?.evaluate(forcePolicyRefresh: true)
        }) == NOTIFY_STATUS_OK {
            awakeNotifyToken = token
        }

        let psCb: IOPowerSourceCallbackType = { refcon in
            guard let refcon else { return }
            Unmanaged<BrightnessSupervisor>.fromOpaque(refcon).takeUnretainedValue().handleExternalChange()
        }
        if let src = IOPSNotificationCreateRunLoopSource(psCb, box.toOpaque())?.takeRetainedValue() {
            powerSourceRunLoopSource = src
            CFRunLoopAddSource(CFRunLoopGetMain(), src, .commonModes)
        }

        wakeObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didWakeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.awakeSince = Date()
            self?.evaluate(forcePolicyRefresh: true)
        }

        signal(SIGTERM, SIG_IGN)
        signal(SIGINT, SIG_IGN)
        let term = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
        term.setEventHandler { [weak self] in self?.shutdownAndExit() }
        term.resume()
        termSource = term

        let intr = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
        intr.setEventHandler { [weak self] in self?.shutdownAndExit() }
        intr.resume()
        intSource = intr

        if parentPid > 1 {
            let pSrc = DispatchSource.makeProcessSource(identifier: parentPid, eventMask: .exit, queue: .main)
            pSrc.setEventHandler { [weak self] in self?.shutdownAndExit() }
            pSrc.resume()
            parentSource = pSrc
            if kill(parentPid, 0) != 0 {
                shutdownAndExit()
            }
        }

        evaluate(forcePolicyRefresh: true)
    }

    func notifyChanged() {
        notify_post("com.asidepulse.changed")
    }

    @discardableResult
    func enterUndim(smooth: Bool) -> Bool {
        let restored = restoreSavedBrightness(at: brightnessUrl, smooth: smooth)
        removeDimmedFile()
        mode = .none
        notifyChanged()
        return restored
    }

    func handlePendingRestore(now: Date, smooth: Bool) -> Bool {
        let restored = enterUndim(smooth: smooth)
        if !restored && readSavedBrightness(at: brightnessUrl) != nil {
            let deadline = restoreDeadline ?? now.addingTimeInterval(5.0)
            restoreDeadline = deadline
            if now < deadline {
                return true
            }
            try? FileManager.default.removeItem(at: brightnessUrl)
        }
        restoreDeadline = nil
        return false
    }

    func evaluate(forcePolicyRefresh: Bool) {
        if stopped { return }
        let now = Date()
        if lastEvaluateAt != .distantPast && now.timeIntervalSince(lastEvaluateAt) > 5.0 {
            awakeSince = now
        }
        lastEvaluateAt = now
        let prevBattery = cachedBattery
        if forcePolicyRefresh || now.timeIntervalSince(lastPolicyPollAt) >= 1.0 {
            cachedAwake = readPulseAwake(stateDir: stateDir)
            cachedBattery = isBatteryPowerSource()
            lastPolicyPollAt = now
        }
        if forcePolicyRefresh || prevBattery != cachedBattery || now.timeIntervalSince(lastDisplaySleepRefresh) >= 60.0 {
            cachedDisplaySleepMin = readPmsetDisplaySleepMinutes(isBattery: cachedBattery)
            lastDisplaySleepRefresh = now
        }

        let closed = lidClosed()
        let ext = externalDisplay()
        let idle = idleSeconds()
        let justOpenedLid = lastClosed && !closed
        if justOpenedLid {
            awakeSince = now
        }

        if !cachedAwake {
            if !closed && (mode != .none || dimmedFileExists() || readSavedBrightness(at: brightnessUrl) != nil) {
                let needsRetry = handlePendingRestore(now: now, smooth: true)
                updateActivityAssertion(active: needsRetry)
                if needsRetry {
                    scheduleNext(after: 0.1, tolerance: 0.02)
                } else {
                    scheduleNext(after: 30.0, tolerance: 5.0)
                }
            } else {
                restoreDeadline = nil
                if closed && (mode != .none || dimmedFileExists()) {
                    removeDimmedFile()
                    mode = .none
                    notifyChanged()
                }
                updateActivityAssertion(active: false)
                scheduleNext(after: 30.0, tolerance: 5.0)
            }
            lastIdleSeconds = idle
            lastClosed = closed
            return
        }

        if closed && ext {
            restoreDeadline = nil
            if mode != .none || dimmedFileExists() {
                removeDimmedFile()
                mode = .none
                notifyChanged()
            }
            updateActivityAssertion(active: false)
            scheduleNext(after: 30.0, tolerance: 5.0)
            lastIdleSeconds = idle
            lastClosed = closed
            return
        }

        if closed && !ext {
            restoreDeadline = nil
            if mode != .lid {
                if let cur = readBrightness() {
                    savePositiveBrightness(cur, to: brightnessUrl)
                }
                if writeBrightness(0.0, smooth: false) {
                    mode = .lid
                    writeDimmedFile(reason: "lid")
                    notifyChanged()
                }
            } else {
                if let cur = readBrightness(), cur > 0.001 {
                    _ = writeBrightness(0.0, smooth: false)
                }
                if !dimmedFileExists() {
                    writeDimmedFile(reason: "lid")
                }
            }
            updateActivityAssertion(active: false)
            scheduleNext(after: 10.0, tolerance: 2.0)
            lastIdleSeconds = idle
            lastClosed = closed
            return
        }

        if mode == .lid || (mode == .none && readSavedBrightness(at: brightnessUrl) != nil) {
            if mode == .lid || justOpenedLid {
                awakeSince = now
            }
            let needsRetry = handlePendingRestore(now: now, smooth: true)
            updateActivityAssertion(active: needsRetry)
            if needsRetry {
                scheduleNext(after: 0.1, tolerance: 0.02)
            } else {
                scheduleNext(after: 15.0, tolerance: 2.0)
            }
            lastIdleSeconds = idle
            lastClosed = closed
            return
        }

        let effectiveIdle = min(idle, max(0, now.timeIntervalSince(awakeSince)))
        let threshold = Double(cachedDisplaySleepMin * 60)
        if mode == .idle {
            let inputArrived = idle < 1.5 || idle < lastIdleSeconds - 0.15
            if cachedDisplaySleepMin <= 0 || inputArrived || effectiveIdle < threshold {
                enterUndim(smooth: true)
                updateActivityAssertion(active: false)
                scheduleNext(after: cachedDisplaySleepMin > 0 ? min(threshold, 30.0) : 30.0, tolerance: 2.0)
            } else {
                if now.timeIntervalSince(dimEnteredAt) >= 1.5 && now.timeIntervalSince(lastIdleClampAt) >= 5.0 {
                    lastIdleClampAt = now
                    if let cur = readBrightness(), cur > 0.001 {
                        _ = writeBrightness(0.0, smooth: false)
                    }
                }
                updateActivityAssertion(active: true)
                let dimmedFor = now.timeIntervalSince(dimEnteredAt)
                if dimmedFor < 30.0 {
                    scheduleNext(after: 0.25, tolerance: 0.05)
                } else {
                    scheduleNext(after: 0.5, tolerance: 0.1)
                }
            }
            lastIdleSeconds = idle
            lastClosed = closed
            return
        }

        if cachedDisplaySleepMin > 0 && effectiveIdle >= threshold && !mediaAssertionActive() {
            if let cur = readBrightness() {
                savePositiveBrightness(cur, to: brightnessUrl)
                if writeBrightness(0.0, smooth: true) {
                    mode = .idle
                    dimEnteredAt = now
                    lastIdleClampAt = now
                    writeDimmedFile(reason: "idle")
                    updateActivityAssertion(active: true)
                    scheduleNext(after: 0.25, tolerance: 0.05)
                    notifyChanged()
                    lastIdleSeconds = idle
                    lastClosed = closed
                    return
                }
            }
        }
        updateActivityAssertion(active: false)
        if cachedDisplaySleepMin > 0 {
            let remaining = max(1.0, threshold - effectiveIdle)
            let wait = min(remaining, 30.0)
            scheduleNext(after: wait, tolerance: min(wait * 0.1, 2.0))
        } else {
            scheduleNext(after: 30.0, tolerance: 5.0)
        }
        lastIdleSeconds = idle
        lastClosed = closed
    }

    func shutdownAndExit() -> Never {
        if !stopped {
            stopped = true
            tickTimer?.invalidate()
            parentSource?.cancel()
            parentSource = nil
            if lidNotifier != 0 { IOObjectRelease(lidNotifier); lidNotifier = 0 }
            if let port = lidPort { IONotificationPortDestroy(port); lidPort = nil }
            if lidRoot != 0 { IOObjectRelease(lidRoot); lidRoot = 0 }
            if awakeNotifyToken != -1 { notify_cancel(awakeNotifyToken); awakeNotifyToken = -1 }
            if let src = powerSourceRunLoopSource {
                CFRunLoopRemoveSource(CFRunLoopGetMain(), src, .commonModes)
                powerSourceRunLoopSource = nil
            }
            if let obs = wakeObserver {
                NSWorkspace.shared.notificationCenter.removeObserver(obs)
                wakeObserver = nil
            }
            if let token = activityToken {
                ProcessInfo.processInfo.endActivity(token)
                activityToken = nil
            }
            if mode == .idle && !lidClosed() {
                _ = restoreSavedBrightness(at: brightnessUrl, smooth: true)
                removeDimmedFile()
            }
            if let text = try? String(contentsOf: pidUrl, encoding: .utf8),
               Int32(text.trimmingCharacters(in: .whitespacesAndNewlines)) == getpid() {
                try? FileManager.default.removeItem(at: pidUrl)
            }
            selfBox?.release()
            selfBox = nil
        }
        exit(0)
    }
}

func runBrightnessWatch(_ args: [String]) -> Never {
    guard args.count >= 3 else {
        fail("usage: pulse-macos brightness-watch <state-dir> [--parent-pid <pid>]")
    }
    let stateDir = URL(fileURLWithPath: args[2])
    var parentPid: Int32 = 0
    var idx = 3
    while idx < args.count {
        if args[idx] == "--parent-pid", idx + 1 < args.count {
            parentPid = Int32(args[idx + 1]) ?? 0
            idx += 2
        } else {
            idx += 1
        }
    }
    let supervisor = BrightnessSupervisor(stateDir: stateDir, parentPid: parentPid)
    supervisor.start()
    withExtendedLifetime(supervisor) {
        RunLoop.main.run()
    }
    exit(0)
}

func interface() -> CWInterface? {
    let client = CWWiFiClient.shared()
    if let names = client.interfaceNames() {
        for name in names {
            if let iface = client.interface(withName: name) { return iface }
        }
    }
    return client.interface()
}

func looksLikeHotspot(_ ssid: String?, savedName: String? = nil) -> Bool {
    guard let ssid else { return false }
    let trimmed = ssid.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { return false }
    if trimmed.range(of: "iphone", options: .caseInsensitive) != nil { return true }
    if let saved = savedName?.trimmingCharacters(in: .whitespacesAndNewlines),
       !saved.isEmpty,
       trimmed.caseInsensitiveCompare(saved) == .orderedSame {
        return true
    }
    return false
}

func looksLikeKnownHotspot(_ ssid: String?) -> Bool {
    return looksLikeHotspot(ssid, savedName: readSavedHotspotName())
}

func hotspotStateFileUrl() -> URL {
    let executable = URL(fileURLWithPath: CommandLine.arguments[0]).resolvingSymlinksInPath()
    return executable.deletingLastPathComponent().appendingPathComponent("pulse-macos-hotspot.json")
}

struct SavedHotspotState {
    let name: String
    let previousSsid: String?
}

func readSavedHotspotState() -> SavedHotspotState? {
    guard let data = try? Data(contentsOf: hotspotStateFileUrl()),
          let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let name = object["name"] as? String, !name.isEmpty else { return nil }
    let previous: String?
    if let raw = object["previousSsid"] as? String, !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        previous = raw
    } else {
        previous = nil
    }
    return SavedHotspotState(name: name, previousSsid: previous)
}

func readSavedHotspotName() -> String? {
    return readSavedHotspotState()?.name
}

func writeSavedHotspotState(name: String?, previousSsid: String? = nil) {
    let url = hotspotStateFileUrl()
    guard let name, !name.isEmpty else {
        try? FileManager.default.removeItem(at: url)
        return
    }
    var pairs: [(String, String)] = [("name", "\"\(jsonEscape(name))\"")]
    if let prev = previousSsid,
       !prev.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
       !looksLikeHotspot(prev) {
        pairs.append(("previousSsid", "\"\(jsonEscape(prev))\""))
    }
    let body = pairs.map { "\"\($0.0)\":\($0.1)" }.joined(separator: ",")
    let text = "{\(body)}\n"
    try? text.write(to: url, atomically: true, encoding: .utf8)
}

func hasNonHotspotIPv4(_ ifaceName: String) -> Bool {
    guard let store = SCDynamicStoreCreate(nil, "aside-pulse" as CFString, nil, nil) else { return false }
    let key = "State:/Network/Interface/\(ifaceName)/IPv4" as CFString
    guard let dict = SCDynamicStoreCopyValue(store, key) as? [String: Any],
          let addrs = dict["Addresses"] as? [String] else { return false }
    return addrs.contains { addr in
        let trimmed = addr.trimmingCharacters(in: .whitespacesAndNewlines)
        return !trimmed.isEmpty && !trimmed.hasPrefix("172.20.10.") && !trimmed.hasPrefix("169.254.")
    }
}

func selectRestoreCandidates(
    previousSsid: String?,
    preferredSsids: [String],
    visibleSsids: Set<String>,
    excludeHotspotName: String?
) -> [String] {
    let excluded = excludeHotspotName?.trimmingCharacters(in: .whitespacesAndNewlines)
    func isEligible(_ ssid: String) -> Bool {
        let trimmed = ssid.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return false }
        if looksLikeHotspot(ssid) { return false }
        if let excluded, !excluded.isEmpty, ssid.caseInsensitiveCompare(excluded) == .orderedSame {
            return false
        }
        return true
    }

    var seen = Set<String>()
    var candidates: [String] = []

    if visibleSsids.isEmpty {
        if let prev = previousSsid, isEligible(prev), seen.insert(prev).inserted {
            candidates.append(prev)
        }
        var addedPreferred = 0
        for ssid in preferredSsids {
            if addedPreferred >= 2 || candidates.count >= 3 { break }
            if isEligible(ssid), seen.insert(ssid).inserted {
                candidates.append(ssid)
                addedPreferred += 1
            }
        }
        return candidates
    }

    if let prev = previousSsid, isEligible(prev), visibleSsids.contains(prev), seen.insert(prev).inserted {
        candidates.append(prev)
    }
    for ssid in preferredSsids {
        if candidates.count >= 3 { break }
        if isEligible(ssid), visibleSsids.contains(ssid), seen.insert(ssid).inserted {
            candidates.append(ssid)
        }
    }
    return candidates
}

func isPersonalHotspotGateway(_ ifaceName: String) -> Bool {
    guard let store = SCDynamicStoreCreate(nil, "aside-pulse" as CFString, nil, nil) else { return false }
    let key = "State:/Network/Interface/\(ifaceName)/IPv4" as CFString
    if let dict = SCDynamicStoreCopyValue(store, key) as? [String: Any] {
        if let addrs = dict["Addresses"] as? [String], addrs.contains(where: { $0.hasPrefix("172.20.10.") }) {
            return true
        }
    }
    let globalKey = "State:/Network/Global/IPv4" as CFString
    if let dict = SCDynamicStoreCopyValue(store, globalKey) as? [String: Any] {
        if let router = dict["Router"] as? String, router == "172.20.10.1" {
            let primary = dict["PrimaryInterface"] as? String
            if primary == nil || primary == ifaceName { return true }
        }
    }
    return false
}

struct InstantHotspotEntry {
    let object: NSObject
    let name: String
    let group: Int
    let signal: Int
}

@objc final class HotspotBrowseDelegate: NSObject {
    var devices: [InstantHotspotEntry] = []
    var firstUpdateAt: Date?

    @objc func session(_ session: AnyObject, updatedFoundDevices list: NSArray) {
        var parsed: [InstantHotspotEntry] = []
        for item in list {
            guard let obj = item as? NSObject else { continue }
            guard let name = obj.value(forKey: "deviceName") as? String, !name.isEmpty else { continue }
            let group = (obj.value(forKey: "group") as? NSNumber)?.intValue ?? 99
            guard group == 1 else { continue }
            let signal = (obj.value(forKey: "signalStrength") as? NSNumber)?.intValue ?? 0
            parsed.append(InstantHotspotEntry(object: obj, name: name, group: group, signal: signal))
        }
        devices = parsed
        if !parsed.isEmpty && firstUpdateAt == nil {
            firstUpdateAt = Date()
        }
    }
}

func loadSharingSession() -> NSObject? {
    guard dlopen("/System/Library/PrivateFrameworks/Sharing.framework/Sharing", RTLD_NOW) != nil else { return nil }
    guard let cls = NSClassFromString("SFRemoteHotspotSession") as? NSObject.Type else { return nil }
    return cls.init()
}

func browseInstantHotspots(timeout: TimeInterval = 2.0) -> (session: NSObject, delegate: HotspotBrowseDelegate, devices: [InstantHotspotEntry])? {
    guard let session = loadSharingSession() else { return nil }
    let delegate = HotspotBrowseDelegate()
    session.setValue(delegate, forKey: "delegate")
    let startSel = NSSelectorFromString("startBrowsing")
    guard session.responds(to: startSel) else { return nil }
    session.perform(startSel)
    let deadline = Date(timeIntervalSinceNow: timeout)
    while Date() < deadline {
        if let first = delegate.firstUpdateAt, Date().timeIntervalSince(first) >= 0.35 {
            break
        }
        RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.05))
    }
    let sorted = delegate.devices.sorted { lhs, rhs in
        if lhs.group != rhs.group { return lhs.group < rhs.group }
        return lhs.signal > rhs.signal
    }
    return (session, delegate, sorted)
}

func stopSharingSession(_ session: NSObject) {
    let stopSel = NSSelectorFromString("stopBrowsing")
    if session.responds(to: stopSel) {
        session.perform(stopSel)
    }
}

func hotspotNetwork(_ iface: CWInterface) -> CWNetwork? {
    guard let networks = try? iface.scanForNetworks(withSSID: nil) else { return nil }
    let saved = readSavedHotspotName()
    return networks.first { looksLikeHotspot($0.ssid, savedName: saved) }
}

func hotspotStatus() {
    let iface = interface()
    let ifaceName = iface?.interfaceName ?? "en0"
    let currentSsid = iface?.ssid()
    if looksLikeKnownHotspot(currentSsid) {
        printJson([("state", "\"connected\""), ("name", "\"\(jsonEscape(currentSsid ?? ""))\"")])
        return
    }
    let onHotspotSubnet = isPersonalHotspotGateway(ifaceName)
    if let found = browseInstantHotspots(timeout: 2.0) {
        defer { stopSharingSession(found.session) }
        if onHotspotSubnet {
            let name = currentSsid ?? readSavedHotspotName() ?? found.devices.first?.name ?? "Personal Hotspot"
            printJson([("state", "\"connected\""), ("name", "\"\(jsonEscape(name))\"")])
            return
        }
        if let first = found.devices.first {
            printJson([("state", "\"ready\""), ("name", "\"\(jsonEscape(first.name))\"")])
            return
        }
    }
    if onHotspotSubnet {
        let name = currentSsid ?? readSavedHotspotName() ?? "Personal Hotspot"
        printJson([("state", "\"connected\""), ("name", "\"\(jsonEscape(name))\"")])
        return
    }
    if !hasNonHotspotIPv4(ifaceName), let iface, let network = hotspotNetwork(iface), let ssid = network.ssid {
        printJson([("state", "\"ready\""), ("name", "\"\(jsonEscape(ssid))\"")])
        return
    }
    printJson([("state", "\"none\""), ("name", "null")])
}

typealias EnableHotspotCompletion = @convention(block) (AnyObject?, NSError?) -> Void
typealias EnableHotspotIMP = @convention(c) (AnyObject, Selector, AnyObject, EnableHotspotCompletion) -> Void

func runNetworksetup(_ args: [String]) -> (status: Int32, output: String) {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/sbin/networksetup")
    process.arguments = args
    let pipe = Pipe()
    process.standardOutput = pipe
    process.standardError = pipe
    do {
        try process.run()
    } catch {
        return (-1, error.localizedDescription)
    }
    let data = pipe.fileHandleForReading.readDataToEndOfFile()
    process.waitUntilExit()
    return (process.terminationStatus, String(data: data, encoding: .utf8) ?? "")
}

func joinWifiViaNetworksetup(ifaceName: String, ssid: String, password: String?) -> String? {
    var args = ["-setairportnetwork", ifaceName, ssid]
    if let password, !password.isEmpty { args.append(password) }
    var lastError = "join failed"
    let retryDelays: [TimeInterval] = [0.0, 1.2, 2.0]
    for (attempt, delay) in retryDelays.enumerated() {
        if attempt > 0 { Thread.sleep(forTimeInterval: delay) }
        let result = runNetworksetup(args)
        let output = result.output
        let hasErrorText = output.contains("Failed to join") || output.contains("Could not find") || output.contains("Error:")
        if result.status == 0 && !hasErrorText {
            let deadline = Date(timeIntervalSinceNow: 8.0)
            while Date() < deadline {
                if let iface = interface(), isPersonalHotspotGateway(ifaceName) || looksLikeHotspot(iface.ssid(), savedName: ssid) {
                    return nil
                }
                Thread.sleep(forTimeInterval: 0.25)
            }
            lastError = "joined but hotspot gateway never appeared"
        } else {
            let trimmed = output.trimmingCharacters(in: .whitespacesAndNewlines)
            lastError = trimmed.isEmpty ? "networksetup exited \(result.status)" : trimmed
        }
    }
    return lastError
}

func preferredWirelessNetworks(iface: CWInterface, ifaceName: String) -> [String] {
    if let profiles = iface.configuration()?.networkProfiles.array as? [CWNetworkProfile] {
        let ssids = profiles.compactMap { $0.ssid }.filter { !$0.isEmpty }
        if !ssids.isEmpty { return ssids }
    }
    let res = runNetworksetup(["-listpreferredwirelessnetworks", ifaceName])
    guard res.status == 0 else { return [] }
    var ssids: [String] = []
    for rawLine in res.output.split(separator: "\n", omittingEmptySubsequences: true) {
        let line = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
        if line.isEmpty { continue }
        if line.hasPrefix("Preferred networks on ") { continue }
        if line.hasPrefix("There aren't any ") { continue }
        ssids.append(line)
    }
    return ssids
}

func visibleWirelessNetworks(iface: CWInterface) -> Set<String> {
    guard let networks = try? iface.scanForNetworks(withSSID: nil) else { return [] }
    var ssids = Set<String>()
    for network in networks {
        if let ssid = network.ssid, !ssid.isEmpty {
            ssids.insert(ssid)
        }
    }
    return ssids
}

func waitForNonHotspotIPv4(_ ifaceName: String, timeout: TimeInterval) -> Bool {
    let deadline = Date(timeIntervalSinceNow: timeout)
    while Date() < deadline {
        if hasNonHotspotIPv4(ifaceName) { return true }
        Thread.sleep(forTimeInterval: 0.2)
    }
    return hasNonHotspotIPv4(ifaceName)
}

func hotspotJoin(force: Bool = false) {
    guard let iface = interface() else { fail("wi-fi unavailable") }
    let ifaceName = iface.interfaceName ?? "en0"
    if !force && (looksLikeKnownHotspot(iface.ssid()) || isPersonalHotspotGateway(ifaceName)) {
        let name = iface.ssid() ?? readSavedHotspotName() ?? "Personal Hotspot"
        printJson([("ok", "true"), ("state", "\"connected\""), ("name", "\"\(jsonEscape(name))\"")])
        return
    }
    let previousSsid: String?
    if let raw = iface.ssid(), !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, !looksLikeKnownHotspot(raw) {
        previousSsid = raw
    } else {
        previousSsid = readSavedHotspotState()?.previousSsid
    }
    func disassociateIfForced() {
        if force {
            iface.disassociate()
            Thread.sleep(forTimeInterval: 0.5)
        }
    }
    if let found = browseInstantHotspots(timeout: 4.0), let target = found.devices.first {
        defer { stopSharingSession(found.session) }
        let sel = NSSelectorFromString("enableRemoteHotspotForDevice:withCompletionHandler:")
        if found.session.responds(to: sel), let method = class_getInstanceMethod(type(of: found.session), sel) {
            let imp = unsafeBitCast(method_getImplementation(method), to: EnableHotspotIMP.self)
            var done = false
            var infoName: String?
            var infoPassword: String?
            var errMsg: String?
            let completion: EnableHotspotCompletion = { info, err in
                if let err {
                    errMsg = err.localizedDescription
                } else if let obj = info as? NSObject {
                    infoName = obj.value(forKey: "name") as? String
                    infoPassword = obj.value(forKey: "password") as? String
                }
                done = true
            }
            imp(found.session, sel, target.object, completion)
            let deadline = Date(timeIntervalSinceNow: 10.0)
            while !done && Date() < deadline {
                RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.05))
            }
            if let errMsg { fail(errMsg) }
            if let ssid = infoName, !ssid.isEmpty {
                disassociateIfForced()
                if let joinError = joinWifiViaNetworksetup(ifaceName: ifaceName, ssid: ssid, password: infoPassword) {
                    fail(joinError)
                }
                writeSavedHotspotState(name: target.name, previousSsid: previousSsid)
                printJson([("ok", "true"), ("state", "\"connected\""), ("name", "\"\(jsonEscape(target.name))\"")])
                return
            }
        }
    }
    if let network = hotspotNetwork(iface) {
        disassociateIfForced()
        if let ssid = network.ssid, !ssid.isEmpty {
            if let joinError = joinWifiViaNetworksetup(ifaceName: ifaceName, ssid: ssid, password: nil) {
                fail(joinError)
            }
            writeSavedHotspotState(name: ssid, previousSsid: previousSsid)
            printJson([("ok", "true"), ("state", "\"connected\""), ("name", "\"\(jsonEscape(ssid))\"")])
            return
        }
        do {
            try iface.associate(to: network, password: nil)
            writeSavedHotspotState(name: network.ssid, previousSsid: previousSsid)
            printJson([("ok", "true"), ("state", "\"connected\"")])
            return
        } catch {
            fail(error.localizedDescription)
        }
    }
    if !hasNonHotspotIPv4(ifaceName), let saved = readSavedHotspotName(), !saved.isEmpty {
        disassociateIfForced()
        if let joinError = joinWifiViaNetworksetup(ifaceName: ifaceName, ssid: saved, password: nil) {
            fail(joinError)
        }
        writeSavedHotspotState(name: saved, previousSsid: previousSsid)
        printJson([("ok", "true"), ("state", "\"connected\""), ("name", "\"\(jsonEscape(saved))\"")])
        return
    }
    fail("no iphone nearby")
}

func hotspotDisconnect() {
    guard let iface = interface() else { fail("wi-fi unavailable") }
    let ifaceName = iface.interfaceName ?? "en0"
    let savedState = readSavedHotspotState()
    let excludeHotspotName = savedState?.name ?? (looksLikeHotspot(iface.ssid()) ? iface.ssid() : nil)
    iface.disassociate()
    writeSavedHotspotState(name: nil)
    let deadline = Date(timeIntervalSinceNow: 2.5)
    while Date() < deadline {
        if !isPersonalHotspotGateway(ifaceName) { break }
        Thread.sleep(forTimeInterval: 0.2)
    }
    var restoredNetwork: String? = nil
    if !hasNonHotspotIPv4(ifaceName) {
        let preferredSsids = preferredWirelessNetworks(iface: iface, ifaceName: ifaceName)
        let visibleSsids = visibleWirelessNetworks(iface: iface)
        let candidates = selectRestoreCandidates(
            previousSsid: savedState?.previousSsid,
            preferredSsids: preferredSsids,
            visibleSsids: visibleSsids,
            excludeHotspotName: excludeHotspotName
        )
        for ssid in candidates {
            let result = runNetworksetup(["-setairportnetwork", ifaceName, ssid])
            let output = result.output
            let hasErrorText = output.contains("Failed to join") || output.contains("Could not find") || output.contains("Error:")
            if result.status == 0 && !hasErrorText && waitForNonHotspotIPv4(ifaceName, timeout: 3.5) {
                restoredNetwork = ssid
                break
            }
        }
        if restoredNetwork == nil && !hasNonHotspotIPv4(ifaceName) {
            try? iface.setPower(false)
            Thread.sleep(forTimeInterval: 0.35)
            try? iface.setPower(true)
            if waitForNonHotspotIPv4(ifaceName, timeout: 3.5) {
                if let current = iface.ssid(), !current.isEmpty, !looksLikeHotspot(current) {
                    restoredNetwork = current
                }
            }
        }
    } else if let current = iface.ssid(), !current.isEmpty, !looksLikeHotspot(current) {
        restoredNetwork = current
    }
    let restoredJson = restoredNetwork.map { "\"\(jsonEscape($0))\"" } ?? "null"
    if let found = browseInstantHotspots(timeout: 1.5) {
        defer { stopSharingSession(found.session) }
        if let first = found.devices.first {
            printJson([
                ("ok", "true"),
                ("state", "\"ready\""),
                ("name", "\"\(jsonEscape(first.name))\""),
                ("restoredNetwork", restoredJson)
            ])
            return
        }
    }
    printJson([
        ("ok", "true"),
        ("state", "\"none\""),
        ("name", "null"),
        ("restoredNetwork", restoredJson)
    ])
}

final class PulsePanel: NSPanel {
    var onCancel: (() -> Void)?

    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    override func cancelOperation(_ sender: Any?) {
        onCancel?()
    }
}

final class PulseWebView: WKWebView {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

final class PulsePanelController: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
    let extDir: URL
    let stateDir: URL
    let parentPid: Int32
    let panel: PulsePanel
    let effectView: NSVisualEffectView
    let webView: PulseWebView
    let width: CGFloat = 296
    var currentHeight: CGFloat = 268
    var isShown = false
    var webLoaded = false
    var pendingShow = false
    var lastOutsideHideAt: Date?
    var lastOutsideHidePoint: NSPoint = .zero
    var lastShownAnchorPoint: NSPoint?
    var signalSource: DispatchSourceSignal?
    var termSource: DispatchSourceSignal?
    var intSource: DispatchSourceSignal?
    var parentSource: DispatchSourceProcess?
    var globalMonitor: Any?
    var localKeyMonitor: Any?
    var currentTheme = ""
    var stateSeq = 0
    var activityToken: NSObjectProtocol?

    init(extDir: URL, stateDir: URL, parentPid: Int32, showImmediately: Bool) {
        self.extDir = extDir
        self.stateDir = stateDir
        self.parentPid = parentPid
        self.pendingShow = showImmediately

        let rect = NSRect(x: 0, y: 0, width: 296, height: 268)
        self.panel = PulsePanel(
            contentRect: rect,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        self.effectView = NSVisualEffectView(frame: rect)

        let config = WKWebViewConfiguration()
        let bridgeJs = """
        (function() {
          document.documentElement.classList.add('ap-native');
          let nextId = 1;
          const pending = new Map();
          window.__ASIDE_PULSE_RESOLVE__ = function(id, payload) {
            const fn = pending.get(id);
            if (!fn) return;
            pending.delete(id);
            fn(payload);
          };
          function post(msg) {
            try { window.webkit.messageHandlers.pulse.postMessage(msg); } catch (_) {}
          }
          function reportHeight() {
            const root = document.getElementById('root');
            if (!root) return;
            const h = Math.ceil(root.getBoundingClientRect().height);
            if (h > 40) post({ type: 'resize', height: h });
          }
          window.__ASIDE_PULSE_NATIVE__ = {
            send: function(payload) {
              return new Promise(function(resolve) {
                const id = nextId++;
                pending.set(id, resolve);
                post({ type: 'cmd', id: id, payload: payload });
              });
            },
            openUrl: function(url) { post({ type: 'openUrl', url: String(url || '') }); },
            setTheme: function(theme) { post({ type: 'theme', theme: String(theme || 'dark') }); },
            resize: function() { requestAnimationFrame(reportHeight); },
            close: function() { post({ type: 'close' }); }
          };
          window.addEventListener('keydown', function(e) {
            if (e.key === 'Escape') post({ type: 'close' });
          });
          window.addEventListener('contextmenu', function(e) {
            e.preventDefault();
          });
          window.addEventListener('DOMContentLoaded', function() {
            const root = document.getElementById('root');
            if (root && typeof ResizeObserver !== 'undefined') {
              new ResizeObserver(reportHeight).observe(root);
            }
            requestAnimationFrame(reportHeight);
          });
        })();
        """
        let userScript = WKUserScript(source: bridgeJs, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        config.userContentController.addUserScript(userScript)
        self.webView = PulseWebView(frame: rect, configuration: config)

        super.init()

        config.userContentController.add(self, name: "pulse")
        self.webView.navigationDelegate = self
        self.webView.setValue(false, forKey: "drawsBackground")
        self.webView.autoresizingMask = [.width, .height]

        self.effectView.material = .hudWindow
        self.effectView.blendingMode = .behindWindow
        self.effectView.state = .inactive
        self.effectView.maskImage = Self.makeRoundedMask(radius: 22.4)
        self.effectView.wantsLayer = true
        self.effectView.layer?.cornerRadius = 22.4
        self.effectView.layer?.cornerCurve = .continuous
        self.effectView.layer?.masksToBounds = true
        self.effectView.layer?.borderWidth = 0.5
        self.effectView.autoresizingMask = [.width, .height]
        self.effectView.addSubview(self.webView)

        self.panel.level = .popUpMenu
        self.panel.isFloatingPanel = true
        self.panel.hidesOnDeactivate = false
        self.panel.becomesKeyOnlyIfNeeded = false
        self.panel.acceptsMouseMovedEvents = true
        self.panel.isOpaque = false
        self.panel.backgroundColor = .clear
        self.panel.hasShadow = true
        self.panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]
        self.panel.contentView = self.effectView
        self.panel.onCancel = { [weak self] in self?.hidePanel() }

        let initialTheme = UserDefaults.standard.string(forKey: "AppleInterfaceStyle") == "Dark" ? "dark" : "light"
        applyTheme(initialTheme)
        writePidFile()
        writePanelState(open: false)
        setupSignals()
        setupMonitors()

        let popupUrl = extDir.appendingPathComponent("popup.html")
        self.webView.loadFileURL(popupUrl, allowingReadAccessTo: extDir)
    }

    static func makeRoundedMask(radius: CGFloat) -> NSImage {
        let edge = ceil(radius) * 2 + 2
        let size = NSSize(width: edge, height: edge)
        let img = NSImage(size: size, flipped: false) { rect in
            NSColor.black.setFill()
            NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius).fill()
            return true
        }
        img.capInsets = NSEdgeInsets(top: radius, left: radius, bottom: radius, right: radius)
        img.resizingMode = .stretch
        return img
    }

    func pidFileUrl() -> URL {
        stateDir.appendingPathComponent("panel.pid")
    }

    func stateJsonUrl() -> URL {
        stateDir.appendingPathComponent("panel-state.json")
    }

    func writePidFile() {
        try? FileManager.default.createDirectory(at: stateDir, withIntermediateDirectories: true)
        try? "\(ProcessInfo.processInfo.processIdentifier)\n".write(to: pidFileUrl(), atomically: true, encoding: .utf8)
    }

    func writePanelState(open: Bool) {
        stateSeq += 1
        let text = "{\"open\":\(open ? "true" : "false"),\"pid\":\(ProcessInfo.processInfo.processIdentifier),\"seq\":\(stateSeq)}\n"
        try? text.write(to: stateJsonUrl(), atomically: true, encoding: .utf8)
    }

    func isOwnPidFile() -> Bool {
        guard let text = try? String(contentsOf: pidFileUrl(), encoding: .utf8),
              let pid = Int32(text.trimmingCharacters(in: .whitespacesAndNewlines)) else { return false }
        return pid == ProcessInfo.processInfo.processIdentifier
    }

    func cleanupAndExit() {
        parentSource?.cancel()
        parentSource = nil
        if let token = activityToken {
            ProcessInfo.processInfo.endActivity(token)
            activityToken = nil
        }
        if isOwnPidFile() {
            writePanelState(open: false)
            try? FileManager.default.removeItem(at: pidFileUrl())
        }
        NSApp.terminate(nil)
    }

    func setupSignals() {
        signal(SIGUSR1, SIG_IGN)
        let usr1 = DispatchSource.makeSignalSource(signal: SIGUSR1, queue: .main)
        usr1.setEventHandler { [weak self] in self?.handleToggleSignal() }
        usr1.resume()
        self.signalSource = usr1

        signal(SIGTERM, SIG_IGN)
        let term = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
        term.setEventHandler { [weak self] in self?.cleanupAndExit() }
        term.resume()
        self.termSource = term

        signal(SIGINT, SIG_IGN)
        let sigint = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
        sigint.setEventHandler { [weak self] in self?.cleanupAndExit() }
        sigint.resume()
        self.intSource = sigint

        if parentPid > 1 {
            let pSrc = DispatchSource.makeProcessSource(identifier: parentPid, eventMask: .exit, queue: .main)
            pSrc.setEventHandler { [weak self] in self?.cleanupAndExit() }
            pSrc.resume()
            self.parentSource = pSrc
            if kill(parentPid, 0) != 0 {
                cleanupAndExit()
            }
        }
    }

    func setupMonitors() {
        globalMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] _ in
            guard let self, self.isShown else { return }
            let loc = NSEvent.mouseLocation
            if !self.panel.frame.contains(loc) {
                self.lastOutsideHideAt = Date()
                self.lastOutsideHidePoint = loc
                self.hidePanel()
            }
        }
        localKeyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            if event.keyCode == 53, let self, self.isShown {
                self.hidePanel()
                return nil
            }
            return event
        }
    }

    func applyTheme(_ theme: String) {
        let next = theme == "light" ? "light" : "dark"
        if next == currentTheme { return }
        currentTheme = next
        if currentTheme == "light" {
            panel.appearance = NSAppearance(named: .aqua)
            effectView.appearance = NSAppearance(named: .aqua)
            effectView.material = .popover
            effectView.layer?.borderColor = NSColor(white: 0.0, alpha: 0.12).cgColor
        } else {
            panel.appearance = NSAppearance(named: .darkAqua)
            effectView.appearance = NSAppearance(named: .darkAqua)
            effectView.material = .hudWindow
            effectView.layer?.borderColor = NSColor(white: 1.0, alpha: 0.13).cgColor
        }
    }

    func handleToggleSignal() {
        let loc = NSEvent.mouseLocation
        if isShown {
            if let anchor = lastShownAnchorPoint, hypot(loc.x - anchor.x, loc.y - anchor.y) >= 48 {
                showPanel()
                return
            }
            hidePanel()
            return
        }
        if let hiddenAt = lastOutsideHideAt, Date().timeIntervalSince(hiddenAt) < 0.50,
           let anchor = lastShownAnchorPoint {
            let clickDist = hypot(loc.x - lastOutsideHidePoint.x, loc.y - lastOutsideHidePoint.y)
            let anchorDist = hypot(loc.x - anchor.x, loc.y - anchor.y)
            if clickDist < 48 && anchorDist < 48 {
                lastOutsideHideAt = nil
                writePanelState(open: isShown)
                return
            }
        }
        showPanel()
    }

    func showPanel() {
        if !webLoaded {
            pendingShow = true
            return
        }
        let mouse = NSEvent.mouseLocation
        lastShownAnchorPoint = mouse
        lastOutsideHideAt = nil
        let screen = NSScreen.screens.first(where: { NSMouseInRect(mouse, $0.frame, false) }) ?? NSScreen.main
        let visible = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        var x = mouse.x - width + 22
        x = min(max(x, visible.minX + 8), visible.maxX - width - 8)
        let topY = min(mouse.y - 16, visible.maxY - 6)
        let y = max(visible.minY + 8, topY - currentHeight)
        if self.activityToken == nil {
            self.activityToken = ProcessInfo.processInfo.beginActivity(
                options: [.userInitiatedAllowingIdleSystemSleep],
                reason: "Aside Pulse panel visible"
            )
        }
        effectView.state = .active
        panel.setFrame(NSRect(x: x, y: y, width: width, height: currentHeight), display: true)
        panel.invalidateShadow()
        panel.orderFrontRegardless()
        panel.makeKeyAndOrderFront(nil)
        panel.makeFirstResponder(webView)
        isShown = true
        writePanelState(open: true)
        webView.evaluateJavaScript("window.__ASIDE_PULSE_SHOW__ && window.__ASIDE_PULSE_SHOW__();", completionHandler: nil)
    }

    func hidePanel() {
        panel.orderOut(nil)
        effectView.state = .inactive
        if let token = activityToken {
            ProcessInfo.processInfo.endActivity(token)
            activityToken = nil
        }
        isShown = false
        writePanelState(open: false)
        webView.evaluateJavaScript("window.__ASIDE_PULSE_HIDE__ && window.__ASIDE_PULSE_HIDE__();", completionHandler: nil)
    }

    func updateHeight(_ rawHeight: CGFloat) {
        let clamped = max(96, min(560, ceil(rawHeight)))
        if abs(clamped - currentHeight) < 1 { return }
        currentHeight = clamped
        if !isShown { return }
        var frame = panel.frame
        let topY = frame.maxY
        let screen = panel.screen ?? NSScreen.main
        let minY = (screen?.visibleFrame.minY ?? 0) + 8
        frame.size.height = clamped
        frame.origin.y = max(minY, topY - clamped)
        panel.setFrame(frame, display: true, animate: false)
        panel.invalidateShadow()
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        webLoaded = true
        if pendingShow {
            pendingShow = false
            showPanel()
        }
    }

    func daemonEndpoint() -> (baseUrl: String, token: String)? {
        let tokenUrl = stateDir.appendingPathComponent("daemon.token")
        guard let rawToken = try? String(contentsOf: tokenUrl, encoding: .utf8) else { return nil }
        let token = rawToken.trimmingCharacters(in: .whitespacesAndNewlines)
        if token.isEmpty { return nil }
        var port = 24719
        let metaUrl = stateDir.appendingPathComponent("daemon.json")
        if let data = try? Data(contentsOf: metaUrl),
           let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let p = obj["port"] as? Int, p > 0, p <= 65535 {
            port = p
        }
        return ("http://127.0.0.1:\(port)", token)
    }

    func resolveJs(_ id: Int, jsonObject: Any) {
        guard let data = try? JSONSerialization.data(withJSONObject: jsonObject),
              let jsonText = String(data: data, encoding: .utf8) else { return }
        DispatchQueue.main.async { [weak self] in
            self?.webView.evaluateJavaScript("window.__ASIDE_PULSE_RESOLVE__(\(id), \(jsonText));", completionHandler: nil)
        }
    }

    func forwardCmd(_ id: Int, payload: [String: Any]) {
        guard let cmd = payload["cmd"] as? String else {
            resolveJs(id, jsonObject: ["ok": false, "error": "bad cmd"])
            return
        }
        guard let endpoint = daemonEndpoint() else {
            resolveJs(id, jsonObject: ["ok": false, "error": "Couldn’t reach local service"])
            return
        }
        var method = "GET"
        var path = "/v1/snapshot"
        var bodyObj: Any? = nil
        var timeout: TimeInterval = 2.5
        switch cmd {
        case "status":
            method = "GET"; path = isShown ? "/v1/snapshot?hotspot=1" : "/v1/snapshot"
        case "routines":
            method = "GET"; path = "/v1/routines"
        case "set_awake":
            method = "POST"; path = "/v1/awake"; bodyObj = ["mode": payload["mode"] ?? "awake"]
        case "get_prefs":
            method = "GET"; path = "/v1/prefs"
        case "set_prefs":
            method = "POST"; path = "/v1/prefs"; bodyObj = payload["prefs"] ?? payload
        case "hotspot_join":
            method = "POST"; path = "/v1/hotspot/join"; bodyObj = [:]; timeout = 30.0
        case "hotspot_disconnect":
            method = "POST"; path = "/v1/hotspot/disconnect"; bodyObj = [:]; timeout = 25.0
        default:
            resolveJs(id, jsonObject: ["ok": false, "error": "unknown cmd"])
            return
        }
        guard let url = URL(string: endpoint.baseUrl + path) else {
            resolveJs(id, jsonObject: ["ok": false, "error": "invalid url"])
            return
        }
        var req = URLRequest(url: url, timeoutInterval: timeout)
        req.httpMethod = method
        req.setValue("Bearer \(endpoint.token)", forHTTPHeaderField: "Authorization")
        if let bodyObj, let bodyData = try? JSONSerialization.data(withJSONObject: bodyObj) {
            req.httpBody = bodyData
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        URLSession.shared.dataTask(with: req) { [weak self] data, response, error in
            guard let self else { return }
            if let error {
                self.resolveJs(id, jsonObject: ["ok": false, "error": error.localizedDescription])
                return
            }
            guard response is HTTPURLResponse,
                  let data, let parsed = try? JSONSerialization.jsonObject(with: data) else {
                self.resolveJs(id, jsonObject: ["ok": false, "error": "Couldn’t reach local service"])
                return
            }
            self.resolveJs(id, jsonObject: parsed)
        }.resume()
    }

    func postOpenUrl(_ targetUrl: String, completion: @escaping () -> Void) {
        guard let endpoint = daemonEndpoint(),
              let url = URL(string: endpoint.baseUrl + "/v1/panel/open-url") else {
            completion()
            return
        }
        var req = URLRequest(url: url, timeoutInterval: 2.0)
        req.httpMethod = "POST"
        req.setValue("Bearer \(endpoint.token)", forHTTPHeaderField: "Authorization")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: ["url": targetUrl])
        URLSession.shared.dataTask(with: req) { _, _, _ in
            DispatchQueue.main.async { completion() }
        }.resume()
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any], let type = body["type"] as? String else { return }
        switch type {
        case "cmd":
            let id = (body["id"] as? NSNumber)?.intValue ?? 0
            let payload = body["payload"] as? [String: Any] ?? [:]
            forwardCmd(id, payload: payload)
        case "resize":
            if let h = (body["height"] as? NSNumber)?.doubleValue {
                updateHeight(CGFloat(h))
            }
        case "theme":
            if let theme = body["theme"] as? String {
                applyTheme(theme)
            }
        case "openUrl":
            if let url = body["url"] as? String, !url.isEmpty {
                postOpenUrl(url) { [weak self] in
                    self?.hidePanel()
                }
            }
        case "close":
            hidePanel()
        default:
            break
        }
    }
}

func runPanel(_ args: [String]) -> Never {
    guard args.count >= 4 else {
        fail("usage: pulse-macos panel <ext-dir> <state-dir> [--parent-pid <pid>] [--show]")
    }
    let extDir = URL(fileURLWithPath: args[2])
    let stateDir = URL(fileURLWithPath: args[3])
    var parentPid: Int32 = 0
    var showImmediately = false
    var idx = 4
    while idx < args.count {
        if args[idx] == "--show" {
            showImmediately = true
            idx += 1
        } else if args[idx] == "--parent-pid", idx + 1 < args.count {
            parentPid = Int32(args[idx + 1]) ?? 0
            idx += 2
        } else {
            idx += 1
        }
    }
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let controller = PulsePanelController(
        extDir: extDir,
        stateDir: stateDir,
        parentPid: parentPid,
        showImmediately: showImmediately
    )
    withExtendedLifetime(controller) {
        app.run()
    }
    exit(0)
}

func runSelftest() {
    var passed = 0
    var failures: [String] = []

    func check<T: Equatable>(_ name: String, _ actual: T, _ expected: T) {
        if actual == expected {
            passed += 1
        } else {
            failures.append("\(name): expected \(expected), got \(actual)")
        }
    }

    check(
        "previousSsid prioritized before visible preferred and capped at 3",
        selectRestoreCandidates(
            previousSsid: "StudioNet",
            preferredSsids: ["HomeNet", "OfficeNet", "CafeNet", "BackupNet"],
            visibleSsids: Set(["HomeNet", "OfficeNet", "StudioNet", "CafeNet"]),
            excludeHotspotName: nil
        ),
        ["StudioNet", "HomeNet", "OfficeNet"]
    )
    check(
        "deduplicates previousSsid and repeated preferred entries",
        selectRestoreCandidates(
            previousSsid: "HomeNet",
            preferredSsids: ["HomeNet", "OfficeNet", "OfficeNet", "CafeNet"],
            visibleSsids: Set(["HomeNet", "OfficeNet", "CafeNet"]),
            excludeHotspotName: nil
        ),
        ["HomeNet", "OfficeNet", "CafeNet"]
    )
    check(
        "skips invisible previousSsid when scan has visible networks",
        selectRestoreCandidates(
            previousSsid: "AwayNet",
            preferredSsids: ["HomeNet", "OfficeNet", "CafeNet", "BackupNet"],
            visibleSsids: Set(["OfficeNet", "CafeNet", "BackupNet"]),
            excludeHotspotName: nil
        ),
        ["OfficeNet", "CafeNet", "BackupNet"]
    )
    check(
        "excludes empty strings, hotspots, and excludeHotspotName case-insensitively",
        selectRestoreCandidates(
            previousSsid: "CustomSpot",
            preferredSsids: ["", "   ", "Sample iPhone", "IPHONE-16", "customspot", "OfficeNet", "CafeNet"],
            visibleSsids: Set(["CustomSpot", "Sample iPhone", "IPHONE-16", "customspot", "OfficeNet", "CafeNet"]),
            excludeHotspotName: "CUSTOMSPOT"
        ),
        ["OfficeNet", "CafeNet"]
    )
    check(
        "empty visibleSsids falls back to previousSsid plus top 2 non-hotspot preferred",
        selectRestoreCandidates(
            previousSsid: "StudioNet",
            preferredSsids: ["Sample iPhone", "StudioNet", "HomeNet", "OfficeNet", "CafeNet"],
            visibleSsids: Set(),
            excludeHotspotName: nil
        ),
        ["StudioNet", "HomeNet", "OfficeNet"]
    )
    check(
        "empty visibleSsids with nil previousSsid picks top 2 non-hotspot preferred",
        selectRestoreCandidates(
            previousSsid: nil,
            preferredSsids: ["Sample iPhone", "CustomSpot", "HomeNet", "OfficeNet", "CafeNet"],
            visibleSsids: Set(),
            excludeHotspotName: "customspot"
        ),
        ["HomeNet", "OfficeNet"]
    )
    check(
        "empty candidates when nothing eligible",
        selectRestoreCandidates(
            previousSsid: "Test iPhone",
            preferredSsids: ["", "My iPhone", "ActiveSpot"],
            visibleSsids: Set(["HomeNet"]),
            excludeHotspotName: "activespot"
        ),
        []
    )
    check(
        "preserves preferred priority order over visible set ordering",
        selectRestoreCandidates(
            previousSsid: nil,
            preferredSsids: ["PriorityOne", "NotNearby", "PriorityTwo", "PriorityThree", "PriorityFour"],
            visibleSsids: Set(["PriorityFour", "PriorityThree", "PriorityTwo", "PriorityOne"]),
            excludeHotspotName: nil
        ),
        ["PriorityOne", "PriorityTwo", "PriorityThree"]
    )
    check(
        "looksLikeHotspot matches custom saved hotspot name case-insensitively",
        looksLikeHotspot("TravelPhone-1", savedName: "travelphone-1"),
        true
    )
    check(
        "looksLikeHotspot rejects unrelated ssid even with saved hotspot name",
        looksLikeHotspot("CafeWifi", savedName: "travelphone-1"),
        false
    )

    if !failures.isEmpty {
        for failure in failures {
            FileHandle.standardError.write(Data((failure + "\n").utf8))
        }
        printJson([("ok", "false"), ("passed", "\(passed)"), ("failed", "\(failures.count)")])
        exit(1)
    }
    printJson([("ok", "true"), ("passed", "\(passed)")])
}

let args = CommandLine.arguments
guard args.count >= 2 else { fail("usage: pulse-macos <power-info|dim|undim|brightness-watch|hotspot-status|hotspot-join|hotspot-disconnect|panel|selftest>") }
switch args[1] {
case "power-info": powerInfo()
case "dim": dim()
case "undim": undim()
case "brightness-watch": runBrightnessWatch(args)
case "hotspot-status": hotspotStatus()
case "hotspot-join": hotspotJoin(force: args.contains("--force"))
case "hotspot-disconnect": hotspotDisconnect()
case "panel": runPanel(args)
case "selftest": runSelftest()
default: fail("unknown subcommand")
}
