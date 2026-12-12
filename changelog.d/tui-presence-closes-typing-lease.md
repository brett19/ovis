### Changed
- `ovis tui` now tells the PC's Ovis server which terminals it shows, so a browser stops drawing predictive echo in
  a terminal the TUI shows and gets no typing lease there until the TUI leaves it. The TUI's typing is never delayed.
