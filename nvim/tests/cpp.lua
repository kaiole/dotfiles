-- Run from nvim/: nvim --headless -u NONE -l tests/cpp.lua
vim.opt.runtimepath:prepend(vim.fn.getcwd())
vim.o.swapfile = false
local cpp = require("config.cpp")
local root = vim.fn.resolve(vim.fn.tempname()) .. "/project with spaces"
vim.fn.mkdir(root .. "/include", "p")

local function current()
	return vim.api.nvim_buf_get_name(0)
end

local source = root .. "/widget.cpp"
local header = root .. "/widget.hpp"
local public = root .. "/include/widget.hh"
vim.fn.writefile({}, source)
vim.cmd.edit(vim.fn.fnameescape(source))
local original_notify, original_input, original_clients = vim.notify, vim.ui.input, vim.lsp.get_clients
local notices = {}
vim.notify = function(msg)
	table.insert(notices, msg)
end
vim.ui.input = function()
	error("navigation must not prompt for a new file")
end
cpp.split()
assert(#notices == 1 and current() == source)
assert(vim.uv.fs_lstat(header) == nil and vim.fn.winnr("$") == 1)

vim.fn.writefile({}, header)
cpp.switch()
assert(current() == header)
cpp.switch()
assert(current() == source)

-- Leave unrelated windows alone and reuse the counterpart when visible.
vim.cmd("new")
local other = vim.api.nvim_get_current_win()
vim.cmd("wincmd p")
cpp.split()
assert(current() == header and vim.fn.winnr("$") == 3)
assert(vim.api.nvim_buf_get_name(vim.api.nvim_win_get_buf(other)) == "")
cpp.split()
assert(current() == source and vim.fn.winnr("$") == 3)

local reply
vim.lsp.get_clients = function()
	return {
		{
			request = function(_, method, _, callback)
				assert(method == "textDocument/switchSourceHeader")
				reply = callback
				return true, 1
			end,
		},
	}
end
vim.fn.writefile({}, public)
cpp.switch()
reply(nil, vim.uri_from_fname(public))
assert(vim.wait(1000, function()
	return current() == public
end))

-- A stale clangd result falls back to the adjacent existing file.
vim.cmd.edit(vim.fn.fnameescape(source))
cpp.switch()
reply(nil, vim.uri_from_fname(root .. "/missing.hpp"))
assert(vim.wait(1000, function()
	return current() == header
end))

vim.notify, vim.ui.input, vim.lsp.get_clients = original_notify, original_input, original_clients
vim.fn.delete(root, "rf")
print("Counterpart tests passed")
