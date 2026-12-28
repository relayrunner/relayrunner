import Foundation

/// Keeps `connect`'s log, app.log, small: one file for this run and app.1.log for what came before.
public enum LogFile {
  /// How big the log gets before it starts over. Each of the two files stays near this.
  public static let limit: UInt64 = 5 << 20

  public static func previous(_ log: URL) -> URL {
    let name = log.deletingPathExtension().lastPathComponent
    return log.deletingLastPathComponent().appendingPathComponent("\(name).1.\(log.pathExtension)")
  }

  /// Before a new run: the last run's log moves to app.1.log, so what ended it can still be read.
  public static func startOver(_ log: URL) {
    guard size(log) > 0 else { return }
    trim(log)
    guard size(log) > 0 else { return }
    try? FileManager.default.removeItem(at: previous(log))
    try? FileManager.default.moveItem(at: log, to: previous(log))
    // `connect` can't start without its log, and a full disk may have no room for a new file. The
    // last one, emptied, has its space already.
    if !FileManager.default.createFile(atPath: log.path, contents: nil, attributes: [.posixPermissions: 0o600]) {
      try? FileManager.default.moveItem(at: previous(log), to: log)
      try? FileHandle(forWritingTo: log).truncate(atOffset: 0)
    }
  }

  /// While `connect` writes to it: past the limit, the end of the log is copied to app.1.log and the
  /// log is emptied in place, since `connect` keeps it open. It must append, or it would go on
  /// writing where it was. On a full disk the copy fails, and emptying it still frees the space.
  public static func trim(_ log: URL, limit: UInt64 = limit) {
    let size = size(log)
    guard size > limit, let file = try? FileHandle(forUpdating: log) else { return }
    defer { try? file.close() }
    if (try? file.seek(toOffset: size - limit)) != nil, let end = try? file.read(upToCount: Int(limit)) {
      let copy = previous(log)
      try? FileManager.default.removeItem(at: copy)
      _ = FileManager.default.createFile(atPath: copy.path, contents: end, attributes: [.posixPermissions: 0o600])
    }
    try? file.truncate(atOffset: 0)
  }

  private static func size(_ file: URL) -> UInt64 {
    let attributes = try? FileManager.default.attributesOfItem(atPath: file.path)
    return (attributes?[.size] as? NSNumber)?.uint64Value ?? 0
  }
}
