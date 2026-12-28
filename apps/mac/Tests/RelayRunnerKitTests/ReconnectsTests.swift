import XCTest

@testable import RelayRunnerKit

final class ReconnectsTests: XCTestCase {
  func testTellsACrashFromBeingStopped() {
    XCTAssertTrue(Reconnects.isCrash(134))
    XCTAssertTrue(Reconnects.isCrash(139))
    for code: Int32 in [0, 1, 6, 130, 137, 143] { XCTAssertFalse(Reconnects.isCrash(code)) }
  }

  func testStopsAfterFourCrashesInAnHour() {
    var reconnects = Reconnects()
    let start = Date(timeIntervalSince1970: 1_800_000_000)
    XCTAssertEqual(reconnects.afterCrash(at: start), 5)
    XCTAssertEqual(reconnects.afterCrash(at: start + 60), 60)
    XCTAssertEqual(reconnects.afterCrash(at: start + 200), 300)
    XCTAssertNil(reconnects.afterCrash(at: start + 600))
    // An hour on, the early ones no longer count.
    XCTAssertEqual(reconnects.afterCrash(at: start + 3900), 60)
    reconnects.reset()
    XCTAssertEqual(reconnects.afterCrash(at: start + 3901), 5)
  }
}
