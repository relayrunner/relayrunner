import AppKit
import Observation
import RelayRunnerKit

/// Keeps `MachineHealth` current while this Mac takes jobs: how much disk is free, and whether a
/// workspace stopped sending it jobs, which `relayrunner whoami --json` says. The menu bar icon
/// shows a warning while there's anything to say, and the menu says what.
@MainActor @Observable
final class HealthWatch {
  static let shared = HealthWatch()

  private(set) var health = MachineHealth()

  @ObservationIgnored private var afterJob: DispatchWorkItem?
  @ObservationIgnored private var askedAt: Date?
  @ObservationIgnored private var asking = false

  /// Checks every few minutes from launch. Each check does nothing while the Mac is off.
  func start() {
    let timer = Timer(timeInterval: 5 * 60, repeats: true) { _ in
      MainActor.assumeIsolated { HealthWatch.shared.check() }
    }
    RunLoop.main.add(timer, forMode: .common)
  }

  /// Checks the disk now, and asks the gateway unless it did in the last minute. `force` asks
  /// anyway, for when the Mac comes online.
  func check(force: Bool = false) {
    guard Connection.shared.isOn else {
      set(MachineHealth())
      return
    }
    let freeDiskMB = Self.freeDiskMB()
    set(MachineHealth(skips: health.skips, freeDiskMB: freeDiskMB))
    guard !asking, force || askedAt.map({ Date().timeIntervalSince($0) >= 60 }) ?? true else { return }
    asking = true
    askedAt = Date()
    Task {
      defer { asking = false }
      // Unreachable or signed out: keep what it knew.
      guard let output = try? await CLI.run(["whoami", "--json"]),
        let skips = MachineHealth.skips(whoami: output.stdout),
        Connection.shared.isOn
      else { return }
      set(MachineHealth(skips: skips, freeDiskMB: freeDiskMB))
    }
  }

  /// After jobs end, since that's what makes a workspace skip this Mac or take it back. The
  /// gateway hears from GitHub a little after a job ends here, and jobs that end close together
  /// make one check.
  func checkAfterJob() {
    afterJob?.cancel()
    let work = DispatchWorkItem { HealthWatch.shared.check(force: true) }
    afterJob = work
    DispatchQueue.main.asyncAfter(deadline: .now() + 30, execute: work)
  }

  private func set(_ next: MachineHealth) {
    if next != health { health = next }
  }

  /// Free space in MB on the disk jobs run from, as `connect` reports it to the dashboard.
  private static func freeDiskMB() -> Int64? {
    let values = try? CLI.home.resourceValues(forKeys: [.volumeAvailableCapacityKey])
    return values?.volumeAvailableCapacity.map { Int64($0) / (1024 * 1024) }
  }
}
