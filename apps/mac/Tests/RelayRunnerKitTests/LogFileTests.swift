import XCTest

@testable import RelayRunnerKit

final class LogFileTests: XCTestCase {
  private var folder: URL!
  private var log: URL { folder.appendingPathComponent("app.log") }
  private var previous: URL { folder.appendingPathComponent("app.1.log") }

  override func setUpWithError() throws {
    folder = FileManager.default.temporaryDirectory.appendingPathComponent("rr-log-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
  }

  override func tearDown() { try? FileManager.default.removeItem(at: folder) }

  func testKeepsTheLastRunsLog() throws {
    LogFile.startOver(log)
    XCTAssertFalse(FileManager.default.fileExists(atPath: previous.path))
    for run in ["first", "second"] {
      try Data(run.utf8).write(to: log)
      LogFile.startOver(log)
      XCTAssertFalse(FileManager.default.fileExists(atPath: log.path))
      XCTAssertEqual(try String(contentsOf: previous, encoding: .utf8), run)
    }
    // Starting twice with nothing logged between doesn't lose it.
    LogFile.startOver(log)
    XCTAssertEqual(try String(contentsOf: previous, encoding: .utf8), "second")
  }

  func testStartsOverInPlacePastTheLimit() throws {
    let descriptor = open(log.path, O_WRONLY | O_CREAT | O_APPEND, 0o600)
    let writer = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
    try writer.write(contentsOf: Data("0123456789".utf8))
    LogFile.trim(log, limit: 10)
    XCTAssertFalse(FileManager.default.fileExists(atPath: previous.path))
    LogFile.trim(log, limit: 4)
    XCTAssertEqual(try String(contentsOf: previous, encoding: .utf8), "6789")
    // The process that has it open carries on from the start.
    try writer.write(contentsOf: Data("next".utf8))
    XCTAssertEqual(try String(contentsOf: log, encoding: .utf8), "next")
  }
}
