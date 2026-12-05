"""Constants for Pi Session."""

DOMAIN = "pi_session"
STATES = ("idle", "busy", "offline")
ACTIVITIES = {
    "idle": "Ready for input",
    "thinking": "Thinking",
    "approval": "Waiting for input",
    "command": "Running a command",
    "editing": "Editing files",
    "reading": "Reading files",
    "tool": "Using a tool",
}
REPORT_TIMEOUT = 90
