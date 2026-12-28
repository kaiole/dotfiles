-- Run from nvim/: nvim --headless -u NONE -l tests/whitebox.lua
local cwd = vim.fn.getcwd()
vim.opt.runtimepath:prepend(cwd)
vim.o.swapfile = false
require("config.cmds")

local root = vim.fn.resolve(vim.fn.tempname())
local dir = root .. "/problem one"
local path = dir .. "/main.cpp"
vim.cmd.Whitebox(vim.fn.fnameescape(dir))
assert(vim.fn.getcwd() == dir)
assert(vim.api.nvim_buf_get_name(0) == path)
assert(vim.fn.readfile(path)[1] == "#include <bits/stdc++.h>")

local notices = {}
vim.notify = function(msg)
	table.insert(notices, msg)
end
vim.fn.chdir(cwd)
vim.fn.writefile({ "// keep" }, path)
vim.cmd.Whitebox(vim.fn.fnameescape(dir))
assert(vim.fn.readfile(path)[1] == "// keep")

vim.cmd.edit(vim.fn.fnameescape(root .. "/unsaved/main.cpp"))
vim.api.nvim_buf_set_lines(0, 0, -1, false, { "// in progress" })
vim.cmd.Whitebox(root .. "/unsaved")
assert(vim.fn.isdirectory(root .. "/unsaved") == 0)
assert(vim.api.nvim_get_current_line() == "// in progress")
assert(vim.fn.getcwd() == cwd)
assert(#notices == 2)

vim.fn.delete(root, "rf")
print("Whitebox tests passed")
