-- argv: tmux executable, socket, session ID, then client TTYs in preference order.
on run argv
    set attachCommand to "/usr/bin/env -u TMUX -u TMUX_PANE " & quoted form of (item 1 of argv) & ¬
        " -N -S " & quoted form of (item 2 of argv) & " attach-session -t " & quoted form of (item 3 of argv)
    tell application "Ghostty"
        repeat with i from 4 to count argv
            set device to item i of argv
            repeat with term in terminals
                if tty of term is device then
                    activate
                    focus term
                    return device
                end if
            end repeat
        end repeat
        set config to new surface configuration
        set command of config to attachCommand
        set win to new window with configuration config
        activate
        activate window win
        -- The window can exist before its pty does.
        repeat 30 times
            try
                set device to tty of focused terminal of selected tab of win
                if device is not missing value and device is not "" then return "new:" & device
            end try
            delay 0.05
        end repeat
        error "Ghostty did not open a terminal"
    end tell
end run
