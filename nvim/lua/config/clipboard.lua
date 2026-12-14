-- In tmux, "+ and "* copies go to the terminal tmux is attached to (OSC 52
-- through load-buffer -w), so they land on the device in use: Ghostty here,
-- Termius on the phone. They also go to this host's clipboard, so "+p gives
-- them back wherever you are. Pastes read this host's clipboard, never the
-- terminal's: Ghostty asks before each read and Termius never answers one,
-- so on the phone paste with Termius's own Paste. Outside tmux, Neovim's own
-- choice stands.
if not vim.env.TMUX or vim.fn.executable("tmux") == 0 then
	return
end

local native_copy, native_paste
if vim.fn.has("mac") == 1 then
	native_copy, native_paste = { "pbcopy" }, { "pbpaste" }
elseif vim.env.WAYLAND_DISPLAY and vim.fn.executable("wl-copy") == 1 then
	native_copy = { "wl-copy", "--type", "text/plain" }
	native_paste = { "wl-paste", "--no-newline" }
end

local function run(cmd, text)
	-- Finish writing before an immediate paste or :quit. Don't let a stuck
	-- or missing clipboard tool prevent the other destination from working.
	local ok, job = pcall(vim.system, cmd, { stdin = text, stdout = false, stderr = false, detach = true })
	local result = ok and job:wait(2000)
	if not result or result.code ~= 0 or result.signal ~= 0 then
		vim.notify("Clipboard copy failed: " .. cmd[1], vim.log.levels.WARN)
	end
end

local function copy(lines)
	local text = table.concat(lines, "\n")
	run({ "tmux", "load-buffer", "-w", "-" }, text)
	if native_copy then
		run(native_copy, text)
	end
end

-- With no native clipboard, the newest tmux buffer holds the last copy.
local paste = native_paste or { "tmux", "save-buffer", "-" }

vim.g.clipboard = {
	name = "tmux-terminal",
	copy = { ["+"] = copy, ["*"] = copy },
	paste = { ["+"] = paste, ["*"] = paste },
}
