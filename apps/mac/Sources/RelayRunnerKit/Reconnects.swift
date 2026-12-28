import Foundation

/// When to start `connect` again after it crashed: soon at first, then less often, and not at all
/// once it has crashed four times in an hour.
public struct Reconnects {
  private static let delays: [TimeInterval] = [5, 60, 300]
  private var crashes: [Date] = []

  public init() {}

  /// Whether an exit code, as CLIProcess gives it (128 and the signal's number), is a crash. Someone
  /// ending the process, with SIGINT, SIGTERM or SIGKILL, isn't one.
  public static func isCrash(_ code: Int32) -> Bool {
    [SIGILL, SIGTRAP, SIGABRT, SIGBUS, SIGSEGV].contains(code - 128)
  }

  /// How long to wait before starting it again, or nil to leave it off.
  public mutating func afterCrash(at now: Date = Date()) -> TimeInterval? {
    crashes.removeAll { now.timeIntervalSince($0) > 3600 }
    let delay = crashes.count < Self.delays.count ? Self.delays[crashes.count] : nil
    crashes.append(now)
    return delay
  }

  /// Someone turned it off, so once it's on again it gets every try.
  public mutating func reset() { crashes = [] }
}
