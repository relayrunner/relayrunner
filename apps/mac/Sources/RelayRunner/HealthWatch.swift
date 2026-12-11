import AppKit
import Observation
import RelayRunnerKit

/// Why this Mac is on but jobs won't come or can fail: the workspaces that stopped sending it jobs,
/// which the gateway tells `connect` as that changes, and whether the disk is nearly full, which
/// the app checks itself every few minutes and as the menu opens. The menu bar icon shows a
/// warning while there's anything to say, and the menu says what.
@MainActor @Observable
final class HealthWatch {
  static let shared = HealthWatch()

  /// Free disk in MB where jobs run, only while it's low.
  private var lowDiskMB: Int64?

  var health: MachineHealth {
    let connection = Connection.shared
    guard connection.isOn else { return MachineHealth() }
    return MachineHealth(skips: connection.skipped, freeDiskMB: lowDiskMB)
  }

  func start() {
    checkDisk()
    let timer = Timer(timeInterval: 5 * 60, repeats: true) { _ in
      MainActor.assumeIsolated { HealthWatch.shared.checkDisk() }
    }
    RunLoop.main.add(timer, forMode: .common)
  }

  func checkDisk() {
    let values = try? CLI.home.resourceValues(forKeys: [.volumeAvailableCapacityKey])
    let free = values?.volumeAvailableCapacity.map { Int64($0) / (1024 * 1024) }
    let low = MachineHealth(freeDiskMB: free).lowDiskMB
    if low != lowDiskMB { lowDiskMB = low }
  }
}
