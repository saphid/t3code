import Foundation
import OSLog

enum T3DeviceLogNative {
  private static let appPrefixes = [
    "com.t3tools", "expo", "dev.expo", "com.facebook.react", "react", "rct", "com.clerk",
  ]

  static func excludeFromBackup(uri: String) -> Bool {
    guard var url = (URL(string: uri).flatMap { $0.isFileURL ? $0 : nil })
      ?? (uri.isEmpty ? nil : URL(fileURLWithPath: uri))
    else { return false }
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    return (try? url.setResourceValues(values)) != nil
  }

  static func readProcessLogs(maxBytes: Int) -> String {
    let limit = max(1_024, min(maxBytes, 1_024 * 1_024))
    guard let store = try? OSLogStore(scope: .currentProcessIdentifier),
      let entries = try? store.getEntries()
    else { return "" }
    let bundleId = Bundle.main.bundleIdentifier?.lowercased() ?? ""
    let fmt = ISO8601DateFormatter()
    fmt.formatOptions = [.withInternetDateTime, .withFractionalSeconds]

    var lines: [String] = []
    var start = 0
    var bytes = 0
    for case let entry as OSLogEntryLog in entries {
      let sub = entry.subsystem.lowercased()
      let isApp = sub.isEmpty
        || (!bundleId.isEmpty && sub.hasPrefix(bundleId))
        || appPrefixes.contains { sub.hasPrefix($0) }
      guard entry.level == .error || entry.level == .fault || (isApp && entry.level != .debug) else {
        continue
      }
      let msg = entry.composedMessage.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !msg.isEmpty else { continue }
      let src = [entry.subsystem, entry.category].filter { !$0.isEmpty }.joined(separator: "/")
      let lvl = entry.level == .error || entry.level == .fault ? "ERROR" : "INFO "
      let line = "\(fmt.string(from: entry.date)) \(lvl) [native:\(src.isEmpty ? "nslog" : src)] \(msg)"
      lines.append(line)
      bytes += line.utf8.count + 1
      while bytes > limit && start < lines.count - 1 {
        bytes -= lines[start].utf8.count + 1
        start += 1
      }
    }
    return start < lines.count ? lines[start...].joined(separator: "\n") : ""
  }
}
