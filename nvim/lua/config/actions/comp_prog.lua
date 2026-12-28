local M = {}

local template = [[
#include <bits/stdc++.h>
using namespace std;

int main() {
    ios::sync_with_stdio(false);
    cin.tie(0);
}
]]

local function create(argument)
	local directory = vim.fs.normalize(vim.fn.fnamemodify(vim.fn.expand(argument), ":p"))
	local path = vim.fs.joinpath(directory, "main.cpp")
	local buf = vim.fn.bufnr(path)
	if buf ~= -1 and vim.bo[buf].modified then
		error("Unsaved changes: " .. path, 0)
	end

	vim.fn.mkdir(directory, "p")
	-- Exclusive creation also protects dangling symlinks.
	local fd, err = vim.uv.fs_open(path, "wx", 438)
	if not fd then
		error(err, 0)
	end
	local written, write_err = vim.uv.fs_write(fd, template, 0)
	local closed, close_err = vim.uv.fs_close(fd)
	if written ~= #template or not closed then
		vim.uv.fs_unlink(path)
		error(write_err or close_err or ("Incomplete write: " .. path), 0)
	end
	vim.cmd.edit(vim.fn.fnameescape(path))
	vim.cmd.cd(vim.fn.fnameescape(directory))
end

function M.create(argument)
	local ok, err = pcall(create, argument)
	if not ok then
		vim.notify("Whitebox: " .. err, vim.log.levels.ERROR)
	end
	return ok
end

return M
