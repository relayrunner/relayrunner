import Foundation

/// Why this Mac is on but jobs won't come or won't finish: a workspace's Router skips it after its
/// jobs kept failing in setup (`skipped` in `relayrunner whoami --json`), or its disk is nearly
/// full. The menu bar icon shows a warning while there is any.
public struct MachineHealth: Equatable {
  /// A workspace whose Router skips this Mac (apps/api/src/routing/machine-health.ts).
  public struct Skip: Equatable, Decodable {
    public var workspace: String
    /// "disk_full", or "setup_failed" after `failures` jobs in a row failed in "Set up job".
    public var cause: String
    public var failures: Int
    /// When the Router lets a trial job through, in ms since 1970.
    public var retryAt: Double

    public init(workspace: String, cause: String, failures: Int, retryAt: Double) {
      self.workspace = workspace
      self.cause = cause
      self.failures = failures
      self.retryAt = retryAt
    }
  }

  /// Under this much free disk, in MB, jobs start to fail. The dashboard warns at the same mark
  /// (LOW_DISK_MB in packages/api-types).
  public static let warnBelowMB: Int64 = 5 * 1024

  public var skips: [Skip] = []
  /// Free disk in MB where jobs run, when it's under `warnBelowMB`.
  public var lowDiskMB: Int64?

  public init(skips: [Skip] = [], freeDiskMB: Int64? = nil) {
    self.skips = skips
    lowDiskMB = freeDiskMB.flatMap { $0 < Self.warnBelowMB ? $0 : nil }
  }

  public var isEmpty: Bool { skips.isEmpty && lowDiskMB == nil }

  /// The skips in `relayrunner whoami --json`. Nil when whoami couldn't ask the gateway; empty
  /// when nothing skips this Mac, or the gateway is older than the field.
  public static func skips(whoami data: Data) -> [Skip]? {
    struct Whoami: Decodable {
      var status: String
      var skipped: [Skip]?
    }
    guard let whoami = try? JSONDecoder().decode(Whoami.self, from: data), whoami.status == "ok" else {
      return nil
    }
    return whoami.skipped ?? []
  }

  /// What the menu says, one line each, worst first. `time` formats a trial's time.
  public func lines(now: Date = Date(), time: (Date) -> String) -> [String] {
    var lines: [String] = []
    for skip in skips {
      let why =
        skip.cause == "disk_full"
        ? "after a job ran out of disk"
        : "after \(skip.failures) jobs in a row failed in setup"
      let retry = Date(timeIntervalSince1970: skip.retryAt / 1000)
      let next = retry > now ? "It sends a test job at \(time(retry))." : "It sends the next job as a test."
      lines.append("\(skip.workspace) stopped sending jobs to this Mac \(why). \(next)")
    }
    if let free = lowDiskMB {
      let gb = String(format: "%.1f", (Double(free) / 1024 * 10).rounded(.down) / 10)
      lines.append("Only \(gb) GB of disk is free. Jobs can fail until you free up space.")
    }
    return lines
  }
}
