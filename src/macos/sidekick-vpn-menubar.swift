import Cocoa
import Foundation

final class MenuBarController: NSObject, NSMenuDelegate {
    private let dataDir: String
    private let pluginRoot: String
    private let nodeBin: String
    private let parentPid: pid_t
    private let statusItem: NSStatusItem
    private let menu = NSMenu()
    private var timer: Timer?
    private var busyTunnelId: String?
    private var lastToggleError: String?

    // Timestamp when tunnel connected (tunnelId -> Date)
    private var connectedSince: [String: Date] = [:]
    private var lastScutilCheck = Date.distantPast
    private var cachedScutilStatus: [String: Bool] = [:]
    private var cachedTunnelsMtime: Date?
    private var cachedRawTunnels: [(id: String, name: String, scutilService: String?)] = []
    private var lastBadgeKey: String = ""
    private var currentInterval: TimeInterval = 0
    private let connectedIcon: NSImage?
    private let inactiveIcon: NSImage?

    init(dataDir: String, pluginRoot: String, nodeBin: String, parentPid: pid_t) {
        self.dataDir = dataDir
        self.pluginRoot = pluginRoot
        self.nodeBin = nodeBin
        self.parentPid = parentPid
        self.statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        let connImg = NSImage(systemSymbolName: "lock.shield.fill", accessibilityDescription: "Sidekick WireGuard VPN Connected")
        connImg?.isTemplate = true
        self.connectedIcon = connImg
        let idleImg = NSImage(systemSymbolName: "shield.lefthalf.filled", accessibilityDescription: "Sidekick WireGuard VPN Inactive")
        idleImg?.isTemplate = true
        self.inactiveIcon = idleImg
        super.init()

        menu.delegate = self
        statusItem.menu = menu
        updateBadge()
    }

    private func scheduleTimer(interval: TimeInterval) {
        if currentInterval == interval && timer != nil { return }
        timer?.invalidate()
        currentInterval = interval
        let t = Timer.scheduledTimer(withTimeInterval: interval, repeats: true) { [weak self] _ in
            guard let self = self else { return }
            if self.isParentGone() {
                self.cleanupOwnPidFile()
                NSApplication.shared.terminate(nil)
                return
            }
            self.updateBadge()
        }
        t.tolerance = interval >= 5.0 ? 1.5 : 0.15
        timer = t
    }

    private func isParentGone() -> Bool {
        guard parentPid > 1 else { return false }
        if kill(parentPid, 0) != 0 && errno == ESRCH {
            return true
        }
        return false
    }

    private func cleanupOwnPidFile() {
        let ownPid = "\(ProcessInfo.processInfo.processIdentifier)"
        if let raw = try? String(contentsOfFile: pidFilePath, encoding: .utf8),
           raw.trimmingCharacters(in: .whitespacesAndNewlines) == ownPid {
            try? FileManager.default.removeItem(atPath: pidFilePath)
        }
    }

    private var tunnelsFilePath: String {
        return (dataDir as NSString).appendingPathComponent("wireguard/tunnels.json")
    }

    private var menuBarPrefPath: String {
        return (dataDir as NSString).appendingPathComponent("wireguard/menubar.json")
    }

    private var pidFilePath: String {
        return (dataDir as NSString).appendingPathComponent("wireguard/menubar.pid")
    }

    struct TunnelItem {
        let id: String
        let name: String
        let scutilService: String?
        let connected: Bool
        let detectedStartTime: Date?
    }

    private func wgStem(_ name: String) -> String {
        let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-")
        var clean = ""
        for scalar in name.unicodeScalars {
            if allowed.contains(scalar) {
                clean.append(Character(scalar))
            } else {
                clean.append("_")
            }
        }
        if clean.isEmpty { return "wg0" }
        if clean.count <= 15 { return clean }
        var h: UInt32 = 0x811c9dc5
        for codeUnit in name.utf16 {
            h ^= UInt32(codeUnit)
            h = h &* 0x01000193
        }
        let suffix = String(format: "%04x", (h ^ (h >> 16)) & 0xffff)
        let prefix = String(clean.prefix(10))
        return "\(prefix)_\(suffix)"
    }

    private func getWgQuickInfo(_ name: String) -> (active: Bool, startTime: Date?) {
        let stem = wgStem(name)
        let nameFile = "/var/run/wireguard/\(stem).name"
        guard FileManager.default.fileExists(atPath: nameFile) else { return (false, nil) }

        var fileDate: Date?
        if let attrs = try? FileManager.default.attributesOfItem(atPath: nameFile),
           let mtime = attrs[.modificationDate] as? Date {
            fileDate = mtime
        }

        if let iface = try? String(contentsOfFile: nameFile, encoding: .utf8)
            .trimmingCharacters(in: .whitespacesAndNewlines),
           !iface.isEmpty {
            let sockPath = "/var/run/wireguard/\(iface).sock"
            let sockExists = FileManager.default.fileExists(atPath: sockPath)
            if sockExists, let sockAttrs = try? FileManager.default.attributesOfItem(atPath: sockPath),
               let sockMtime = sockAttrs[.modificationDate] as? Date {
                fileDate = sockMtime
            }
            return (sockExists, fileDate)
        }
        return (false, nil)
    }

    private func getOpenVpnInfo(_ tunnelId: String) -> (active: Bool, startTime: Date?) {
        let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-")
        var safeId = ""
        for scalar in tunnelId.unicodeScalars where allowed.contains(scalar) {
            safeId.append(Character(scalar))
        }
        let pidFile = (dataDir as NSString).appendingPathComponent("wireguard/ovpn-\(safeId).pid")
        guard FileManager.default.fileExists(atPath: pidFile),
              let raw = try? String(contentsOfFile: pidFile, encoding: .utf8),
              let pidVal = Int32(raw.trimmingCharacters(in: .whitespacesAndNewlines)),
              pidVal > 1 else {
            return (false, nil)
        }
        let alive = (kill(pidVal, 0) == 0 || errno == EPERM)
        guard alive else { return (false, nil) }
        // Verify the PID is still an openvpn process (prevents false positives on recycled PIDs)
        let ps = Process()
        ps.executableURL = URL(fileURLWithPath: "/bin/ps")
        ps.arguments = ["-p", "\(pidVal)", "-o", "command="]
        let outPipe = Pipe()
        ps.standardOutput = outPipe
        ps.standardError = FileHandle.nullDevice
        do {
            try ps.run()
            let cmd = String(data: outPipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)?
                .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            ps.waitUntilExit()
            let bin = cmd.split(whereSeparator: { $0.isWhitespace }).first.map(String.init) ?? ""
            guard bin == "openvpn" || bin.hasSuffix("/openvpn") else { return (false, nil) }
        } catch {
            return (false, nil)
        }
        var fileDate: Date?
        if let attrs = try? FileManager.default.attributesOfItem(atPath: pidFile),
           let mtime = attrs[.modificationDate] as? Date {
            fileDate = mtime
        }
        return (true, fileDate)
    }

    private func isScutilConnected(_ service: String, forceFresh: Bool = false) -> Bool {
        let now = Date()
        let ttl: TimeInterval = (busyTunnelId != nil || !connectedSince.isEmpty) ? 3.0 : 10.0
        if !forceFresh, now.timeIntervalSince(lastScutilCheck) < ttl, let cached = cachedScutilStatus[service] {
            return cached
        }
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/sbin/scutil")
        proc.arguments = ["--nc", "status", service]
        let pipe = Pipe()
        proc.standardOutput = pipe
        proc.standardError = Pipe()
        do {
            try proc.run()
            proc.waitUntilExit()
            let data = pipe.fileHandleForReading.readDataToEndOfFile()
            let firstLine = String(data: data, encoding: .utf8)?
                .components(separatedBy: .newlines).first?
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .lowercased() ?? ""
            let isConn = (firstLine == "connected")
            cachedScutilStatus[service] = isConn
            lastScutilCheck = now
            return isConn
        } catch {
            return false
        }
    }

    private func loadRawTunnels() -> [(id: String, name: String, scutilService: String?)] {
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: tunnelsFilePath),
              let mtime = attrs[.modificationDate] as? Date else {
            cachedTunnelsMtime = nil
            cachedRawTunnels = []
            return []
        }
        if let cachedMtime = cachedTunnelsMtime, cachedMtime == mtime {
            return cachedRawTunnels
        }
        guard let data = try? Data(contentsOf: URL(fileURLWithPath: tunnelsFilePath)),
              let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let list = root["tunnels"] as? [[String: Any]] else {
            cachedTunnelsMtime = nil
            cachedRawTunnels = []
            return []
        }
        var parsed: [(id: String, name: String, scutilService: String?)] = []
        for raw in list {
            guard let id = raw["id"] as? String,
                  let name = raw["name"] as? String else { continue }
            parsed.append((id: id, name: name, scutilService: raw["scutilService"] as? String))
        }
        cachedTunnelsMtime = mtime
        cachedRawTunnels = parsed
        return parsed
    }

    private func loadTunnels(forceFreshScutil: Bool = false) -> [TunnelItem] {
        let rawList = loadRawTunnels()
        var items: [TunnelItem] = []
        for raw in rawList {
            let id = raw.id
            let name = raw.name
            let scutilSvc = raw.scutilService
            let wgInfo = getWgQuickInfo(name)
            var active = wgInfo.active
            var startTime = wgInfo.startTime

            if !active {
                let ovpnInfo = getOpenVpnInfo(id)
                if ovpnInfo.active {
                    active = true
                    startTime = ovpnInfo.startTime
                }
            }

            if !active, let svc = scutilSvc, !svc.isEmpty {
                active = isScutilConnected(svc, forceFresh: forceFreshScutil)
            }

            if active {
                if let recorded = connectedSince[id] {
                    startTime = recorded
                } else {
                    let chosen = startTime ?? Date()
                    connectedSince[id] = chosen
                    startTime = chosen
                }
            } else {
                connectedSince.removeValue(forKey: id)
            }

            items.append(TunnelItem(id: id, name: name, scutilService: scutilSvc, connected: active, detectedStartTime: startTime))
        }
        return items
    }

    private func formatDuration(_ interval: TimeInterval) -> String {
        let totalSeconds = max(0, Int(interval))
        let seconds = totalSeconds % 60
        let minutes = (totalSeconds / 60) % 60
        let hours = totalSeconds / 3600
        if hours > 0 {
            return String(format: "%d:%02d:%02d", hours, minutes, seconds)
        } else {
            return String(format: "%02d:%02d", minutes, seconds)
        }
    }

    func updateBadge() {
        let tunnels = loadTunnels()
        let activeTunnel = tunnels.first(where: { $0.connected })
        // 1s tick only when active/switching for live elapsed timer; 5s when idle
        scheduleTimer(interval: (activeTunnel != nil || busyTunnelId != nil) ? 1.0 : 5.0)
        guard let button = statusItem.button else { return }

        if let busyId = busyTunnelId, let busyTunnel = tunnels.first(where: { $0.id == busyId }) {
            let key = "busy:\(busyId)"
            if lastBadgeKey == key { return }
            lastBadgeKey = key
            if let img = inactiveIcon {
                button.image = img
                button.imagePosition = .imageLeading
            }
            let attr = NSMutableAttributedString()
            attr.append(NSAttributedString(
                string: " ●",
                attributes: [
                    .foregroundColor: NSColor.systemOrange,
                    .font: NSFont.systemFont(ofSize: 10, weight: .bold)
                ]
            ))
            button.attributedTitle = attr
            button.toolTip = "Sidekick WireGuard: Switching \(busyTunnel.name)…"
            return
        }

        if let active = activeTunnel {
            let start = active.detectedStartTime ?? connectedSince[active.id] ?? Date()
            let elapsed = Date().timeIntervalSince(start)
            let timeStr = formatDuration(elapsed)
            let key = "active:\(active.id):\(timeStr)"
            if lastBadgeKey == key { return }
            lastBadgeKey = key

            if let img = connectedIcon {
                button.image = img
                button.imagePosition = .imageLeading
            }

            let attr = NSMutableAttributedString()
            attr.append(NSAttributedString(
                string: " ● ",
                attributes: [
                    .foregroundColor: NSColor.systemGreen,
                    .font: NSFont.systemFont(ofSize: 9, weight: .bold)
                ]
            ))
            attr.append(NSAttributedString(
                string: timeStr,
                attributes: [
                    .font: NSFont.monospacedDigitSystemFont(ofSize: 12, weight: .medium)
                ]
            ))

            button.attributedTitle = attr
            button.toolTip = "Sidekick WireGuard: Connected to \(active.name) (\(timeStr))"
        } else {
            let key = "inactive"
            if lastBadgeKey == key { return }
            lastBadgeKey = key
            if let img = inactiveIcon {
                button.image = img
                button.imagePosition = .imageLeading
            }
            button.attributedTitle = NSAttributedString(string: "")
            button.title = ""
            button.toolTip = "Sidekick WireGuard: Inactive"
        }
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        let tunnels = loadTunnels(forceFreshScutil: true)
        let activeTunnel = tunnels.first(where: { $0.connected })

        let statusTitle: String
        var timeSuffix = ""
        if let active = activeTunnel {
            let start = active.detectedStartTime ?? connectedSince[active.id] ?? Date()
            let timeStr = formatDuration(Date().timeIntervalSince(start))
            timeSuffix = " (\(timeStr))"
        }

        if let busyId = busyTunnelId, let t = tunnels.first(where: { $0.id == busyId }) {
            statusTitle = "Status: Switching \(t.name)…"
        } else if let active = activeTunnel {
            statusTitle = "Status: Connected to \(active.name)\(timeSuffix)"
        } else {
            statusTitle = "Status: Inactive"
        }
        let headerItem = NSMenuItem(title: statusTitle, action: nil, keyEquivalent: "")
        headerItem.isEnabled = false
        menu.addItem(headerItem)

        if let err = lastToggleError, !err.isEmpty {
            let errItem = NSMenuItem(title: "Error: \(err)", action: nil, keyEquivalent: "")
            errItem.isEnabled = false
            menu.addItem(errItem)
        }

        if let active = activeTunnel {
            let discItem = NSMenuItem(title: "Deactivate \(active.name)", action: #selector(handleTunnelClick(_:)), keyEquivalent: "")
            discItem.target = self
            discItem.representedObject = active.id
            menu.addItem(discItem)
        }

        menu.addItem(NSMenuItem.separator())

        if tunnels.isEmpty {
            let emptyItem = NSMenuItem(title: "No tunnels configured in Sidekick", action: nil, keyEquivalent: "")
            emptyItem.isEnabled = false
            menu.addItem(emptyItem)
        } else {
            for t in tunnels {
                let durationLabel = t.connected ? timeSuffix : ""
                let item = NSMenuItem(title: "\(t.name)\(durationLabel)", action: #selector(handleTunnelClick(_:)), keyEquivalent: "")
                item.target = self
                item.representedObject = t.id
                item.state = t.connected ? .on : .off
                menu.addItem(item)
            }
        }

        menu.addItem(NSMenuItem.separator())

        let hideItem = NSMenuItem(title: "Hide Menu Bar Icon", action: #selector(handleHideMenuBar), keyEquivalent: "")
        hideItem.target = self
        menu.addItem(hideItem)
    }

    @objc private func handleTunnelClick(_ sender: NSMenuItem) {
        guard let tunnelId = sender.representedObject as? String else { return }
        busyTunnelId = tunnelId
        lastToggleError = nil
        updateBadge()

        let cliPath = (pluginRoot as NSString).appendingPathComponent("src/vpn_cli.mjs")
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: nodeBin)
        proc.arguments = ["--no-warnings=ExperimentalWarning", cliPath, "--data-dir", dataDir, "toggle", tunnelId]
        let errPipe = Pipe()
        proc.standardError = errPipe
        proc.terminationHandler = { [weak self] p in
            let errData = errPipe.fileHandleForReading.readDataToEndOfFile()
            let errMsg = String(data: errData, encoding: .utf8)?
                .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            DispatchQueue.main.async {
                self?.busyTunnelId = nil
                if p.terminationStatus != 0 {
                    self?.lastToggleError = errMsg.isEmpty ? "VPN command failed (exit \(p.terminationStatus))" : String(errMsg.prefix(120))
                }
                self?.lastScutilCheck = Date.distantPast
                self?.updateBadge()
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) {
                    self?.updateBadge()
                }
            }
        }
        try? proc.run()
    }

    @objc private func handleHideMenuBar() {
        let json = "{\"visible\":false}\n"
        try? json.write(toFile: menuBarPrefPath, atomically: true, encoding: .utf8)
        try? FileManager.default.removeItem(atPath: pidFilePath)
        NSApplication.shared.terminate(nil)
    }
}

var dataDirArg = (NSHomeDirectory() as NSString).appendingPathComponent(".gemini/antigravity/plugin_data/sidekick")
var pluginRootArg = FileManager.default.currentDirectoryPath
var nodeBinArg = "/opt/homebrew/bin/node"
var parentPidArg: pid_t = 0

let args = CommandLine.arguments
var idx = 1
while idx < args.count {
    let a = args[idx]
    if a == "--data-dir", idx + 1 < args.count {
        dataDirArg = args[idx + 1]
        idx += 2
    } else if a == "--plugin-root", idx + 1 < args.count {
        pluginRootArg = args[idx + 1]
        idx += 2
    } else if a == "--node-bin", idx + 1 < args.count {
        nodeBinArg = args[idx + 1]
        idx += 2
    } else if a == "--parent-pid", idx + 1 < args.count {
        parentPidArg = pid_t(Int32(args[idx + 1]) ?? 0)
        idx += 2
    } else {
        idx += 1
    }
}

let wgDir = (dataDirArg as NSString).appendingPathComponent("wireguard")
try? FileManager.default.createDirectory(atPath: wgDir, withIntermediateDirectories: true)
let pidPath = (wgDir as NSString).appendingPathComponent("menubar.pid")
try? "\(ProcessInfo.processInfo.processIdentifier)\n".write(toFile: pidPath, atomically: true, encoding: .utf8)

signal(SIGTERM) { _ in
    exit(0)
}
signal(SIGINT) { _ in
    exit(0)
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let controller = MenuBarController(dataDir: dataDirArg, pluginRoot: pluginRootArg, nodeBin: nodeBinArg, parentPid: parentPidArg)
withExtendedLifetime(controller) {
    app.run()
}
