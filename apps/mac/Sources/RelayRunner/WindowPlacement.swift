import AppKit
import SwiftUI

extension View {
  /// Opens the window this view is in where it was last left, after closing it or quitting.
  /// SwiftUI's Settings window opens centered every time and ignores AppKit's frame autosave, so
  /// this keeps its top-left corner. Only the corner, since Settings sizes itself to each tab.
  func remembersPlacement(_ name: String) -> some View {
    background(WindowPlacement(key: "Window Top Left \(name)"))
  }
}

private struct WindowPlacement: NSViewRepresentable {
  let key: String
  func makeNSView(context: Context) -> NSView { PlacementView(key: key) }
  func updateNSView(_ nsView: NSView, context: Context) {}
}

private final class PlacementView: NSView {
  private let key: String
  private var observers: [NSObjectProtocol] = []
  /// Whether this showing of the window has been put back yet. Moves after that are the person's.
  private var placed = false

  init(key: String) {
    self.key = key
    super.init(frame: .zero)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

  override func viewDidMoveToWindow() {
    super.viewDidMoveToWindow()
    let center = NotificationCenter.default
    observers.forEach(center.removeObserver)
    observers = []
    guard let window else { return }
    placed = false
    place(window)
    // SwiftUI can center the window again as it shows it, and reopening Settings shows the same
    // window again, so it's put back when it comes on screen. Where it was is saved as it closes,
    // and when the app quits with it open.
    observers = [
      center.addObserver(forName: NSWindow.didChangeOcclusionStateNotification, object: window, queue: .main) {
        [weak self, weak window] _ in
        MainActor.assumeIsolated {
          guard let self, let window, !self.placed, window.occlusionState.contains(.visible) else { return }
          self.place(window)
          self.placed = true
        }
      },
      center.addObserver(forName: NSWindow.willCloseNotification, object: window, queue: .main) {
        [weak self, weak window] _ in
        MainActor.assumeIsolated {
          guard let self, let window else { return }
          self.save(window)
          self.placed = false
        }
      },
      center.addObserver(forName: NSApplication.willTerminateNotification, object: nil, queue: .main) {
        [weak self, weak window] _ in
        MainActor.assumeIsolated {
          guard let self, let window, window.isVisible else { return }
          self.save(window)
        }
      },
    ]
  }

  private func save(_ window: NSWindow) {
    let frame = window.frame
    UserDefaults.standard.set(NSStringFromPoint(NSPoint(x: frame.minX, y: frame.maxY)), forKey: key)
  }

  /// Moves the window's top-left corner back, unless that spot is no longer on any screen (a
  /// display was unplugged), where the window stays where macOS put it.
  private func place(_ window: NSWindow) {
    guard let saved = UserDefaults.standard.string(forKey: key) else { return }
    let corner = NSPointFromString(saved)
    let probe = NSPoint(x: corner.x + 40, y: corner.y - 10)
    guard NSScreen.screens.contains(where: { $0.visibleFrame.contains(probe) }) else { return }
    window.setFrameTopLeftPoint(corner)
  }
}
