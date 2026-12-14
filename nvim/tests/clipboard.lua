-- Run from nvim/: nvim --headless -u NONE -l tests/clipboard.lua
-- Slow consumers expose a copy that returns before the data is delivered.
-- Keep all system clipboard tools and the real tmux server out of reach.
local bin = vim.fn.tempname()
vim.fn.mkdir(bin, "p")
vim.env.PATH = bin
vim.env.TMUX = "test"
vim.env.WAYLAND_DISPLAY = "test"

local function stub(name, body)
	local path = bin .. "/" .. name
	vim.fn.writefile({ "#!/bin/sh", body }, path)
	assert(vim.fn.setfperm(path, "rwx------") == 1)
end

stub("tmux", [[/bin/sleep 0.03; /bin/cat > "$PATH/terminal"]])
local mac = vim.fn.has("mac") == 1
local native = mac and "pbcopy" or "wl-copy"
stub(native, [[/bin/sleep 0.03; /bin/cat > "$PATH/host"]])
stub(mac and "pbpaste" or "wl-paste", [[/bin/cat "$PATH/host"]])

dofile("lua/config/clipboard.lua")
for _, text in ipairs({ "first\nsecond", string.rep("x", 1000000) }) do
	vim.fn.setreg("+", text)
	assert(vim.fn.getreg("+") == text, "immediate paste did not read the new host clipboard")
	assert(table.concat(vim.fn.readfile(bin .. "/terminal", "b"), "\n") == text, "incomplete terminal copy")
end

-- A failed terminal write should warn but not skip the native copy.
stub("tmux", "exit 1")
local warning
vim.notify = function(message)
	warning = message
end
vim.fn.setreg("+", "still local")
assert(warning and warning:find("tmux"), "missing terminal failure warning")
assert(vim.fn.getreg("+") == "still local")
vim.fn.delete(bin, "rf")
print("clipboard tests passed")
