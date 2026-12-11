import Foundation
import RelayRunnerKit
import XCTest

final class MachineHealthTests: XCTestCase {
  func testReadsSkipsFromWhoami() {
    let json = #"""
      {"status":"ok","machine":{"id":"m_1"},"skipped":[
        {"workspaceId":"ws_1","workspace":"Acme","cause":"disk_full","failures":1,"retryAt":42}
      ]}
      """#
    let skips = MachineHealth.skips(whoami: Data(json.utf8))
    XCTAssertEqual(skips, [MachineHealth.Skip(workspace: "Acme", cause: "disk_full", failures: 1, retryAt: 42)])
    // A gateway older than `skipped`.
    XCTAssertEqual(MachineHealth.skips(whoami: Data(#"{"status":"ok"}"#.utf8)), [])
    XCTAssertNil(MachineHealth.skips(whoami: Data(#"{"status":"unverified","reason":"offline"}"#.utf8)))
    XCTAssertNil(MachineHealth.skips(whoami: Data("nope".utf8)))
  }

  func testWarnsOnlyUnderLowDisk() {
    XCTAssertTrue(MachineHealth(freeDiskMB: 6 * 1024).isEmpty)
    XCTAssertTrue(MachineHealth(freeDiskMB: nil).isEmpty)
    let low = MachineHealth(freeDiskMB: 3277)
    XCTAssertEqual(low.lowDiskMB, 3277)
    XCTAssertEqual(
      low.lines(time: { _ in "" }),
      ["Only 3.2 GB of disk is free. Jobs can fail until you free up space."]
    )
  }

  func testSaysWhyAndWhenItTriesAgain() {
    let now = Date(timeIntervalSince1970: 1000)
    let health = MachineHealth(skips: [
      .init(workspace: "Acme", cause: "disk_full", failures: 1, retryAt: 2_000_000),
      .init(workspace: "Side", cause: "setup_failed", failures: 3, retryAt: 0),
    ])
    XCTAssertEqual(
      health.lines(now: now, time: { _ in "3:40 PM" }),
      [
        "Acme stopped sending jobs to this Mac after a job ran out of disk. It sends a test job at 3:40 PM.",
        "Side stopped sending jobs to this Mac after 3 jobs in a row failed in setup. It sends the next job as a test.",
      ]
    )
  }
}
