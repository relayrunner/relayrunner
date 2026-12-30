// swift-tools-version: 5.10
import PackageDescription

let package = Package(
  name: "RelayRunner",
  platforms: [.macOS(.v14)],
  targets: [
    // What the app reads from and says to `relayrunner connect --events`, kept apart from the UI so
    // `swift test` covers it.
    .target(name: "RelayRunnerKit"),
    .testTarget(
      name: "RelayRunnerKitTests",
      dependencies: ["RelayRunnerKit"]
    ),
  ]
)

// The app itself needs macOS. Elsewhere (Linux CI) the package is just RelayRunnerKit and its
// tests, so `swift test` checks the CLI's events on every pull request.
#if os(macOS)
  // Keep the updater in step with scripts/setup-sparkle.sh. Linux tests only use RelayRunnerKit.
  package.dependencies.append(
    .package(url: "https://github.com/sparkle-project/Sparkle", exact: "2.9.4")
  )
  package.targets.append(
    .executableTarget(
      name: "RelayRunner",
      dependencies: ["RelayRunnerKit", .product(name: "Sparkle", package: "Sparkle")],
      // build-app.sh puts Sparkle.framework in Contents/Frameworks.
      linkerSettings: [.unsafeFlags(["-Xlinker", "-rpath", "-Xlinker", "@executable_path/../Frameworks"])]
    ))
#endif
