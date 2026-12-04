import Foundation

/// How much this Mac has run: jobs today, and every job and the time they took since it started
/// keeping count. From the CLI's files in ~/.relayrunner: totals.json for the lifetime numbers and
/// history.jsonl, which keeps the newest jobs, for today's.
public struct JobStats: Equatable {
  public var today: Int
  public var jobs: Int
  public var durationMs: Double
  /// When the first job counted started.
  public var since: Date?

  public init(today: Int, jobs: Int, durationMs: Double, since: Date?) {
    self.today = today
    self.jobs = jobs
    self.durationMs = durationMs
    self.since = since
  }

  /// Nil until this Mac has run a job.
  public static func load(home: URL, now: Date = Date(), calendar: Calendar = .current) -> JobStats? {
    let history = (try? Data(contentsOf: home.appendingPathComponent("history.jsonl"))) ?? Data()
    let totals = try? Data(contentsOf: home.appendingPathComponent("totals.json"))
    return parse(history: history, totals: totals, now: now, calendar: calendar)
  }

  public static func parse(history: Data, totals: Data?, now: Date = Date(), calendar: Calendar = .current) -> JobStats? {
    let entries = String(decoding: history, as: UTF8.self)
      .split(separator: "\n")
      .compactMap { try? JSONDecoder().decode(Entry.self, from: Data($0.utf8)) }
    let today = entries.filter { calendar.isDate(Date(timeIntervalSince1970: $0.startedAtMs / 1000), inSameDayAs: now) }.count
    // A CLI from before totals.json counts only what its history file still holds.
    let counted =
      totals.flatMap { try? JSONDecoder().decode(Totals.self, from: $0) }
      ?? Totals(
        jobs: entries.count, durationMs: entries.reduce(0) { $0 + $1.durationMs },
        sinceMs: entries.map(\.startedAtMs).min() ?? 0)
    guard counted.jobs > 0 else { return nil }
    return JobStats(
      today: today, jobs: counted.jobs, durationMs: counted.durationMs,
      since: counted.sinceMs > 0 ? Date(timeIntervalSince1970: counted.sinceMs / 1000) : nil)
  }

  /// "3 jobs today · 1,204 jobs and 86 hours in all"
  public func summary(locale: Locale = .current) -> String {
    func count(_ n: Int, _ noun: String) -> String {
      "\(n.formatted(.number.locale(locale))) \(noun)\(n == 1 ? "" : "s")"
    }
    // 45 minutes, 1 hour, 86 hours.
    let minutes = Int((durationMs / 60_000).rounded())
    let time = minutes < 60 ? count(minutes, "minute") : count(Int((Double(minutes) / 60).rounded()), "hour")
    return "\(count(today, "job")) today · \(count(jobs, "job")) and \(time) in all"
  }

  private struct Entry: Decodable {
    var startedAtMs: Double
    var durationMs: Double
  }

  private struct Totals: Decodable {
    var jobs: Int
    var durationMs: Double
    var sinceMs: Double
  }
}
