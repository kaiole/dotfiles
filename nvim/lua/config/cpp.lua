local M = {}

local headers = { h = true, hh = true, hpp = true, hxx = true }
local sources = { c = true, cc = true, cpp = true, cxx = true, m = true, mm = true }

local function adjacent(path)
	local ext = vim.fn.fnamemodify(path, ":e"):lower()
	local stem = vim.fn.fnamemodify(path, ":r")
	if headers[ext] then
		return stem .. ".cpp"
	elseif sources[ext] then
		return stem .. ".hpp"
	end
end

local function open(split)
	local buf = vim.api.nvim_get_current_buf()
	local win = vim.api.nvim_get_current_win()

	local function visit(path)
		-- Don't redirect a different buffer while waiting for clangd.
		if vim.api.nvim_get_current_win() ~= win or vim.api.nvim_get_current_buf() ~= buf then
			return
		end
		if not path or vim.fn.filereadable(path) == 0 then
			path = adjacent(vim.api.nvim_buf_get_name(buf))
		end
		if not path or vim.fn.filereadable(path) == 0 then
			vim.notify("No matching header or source found", vim.log.levels.INFO)
			return
		end

		if not split then
			vim.cmd.edit(vim.fn.fnameescape(path))
			return
		end
		local visible = vim.fn.bufwinid(path)
		if visible ~= -1 then
			vim.api.nvim_set_current_win(visible)
			return
		end
		local header = headers[vim.fn.fnamemodify(path, ":e"):lower()]
		vim.cmd((header and "leftabove" or "rightbelow") .. " vsplit " .. vim.fn.fnameescape(path))
	end

	local client = vim.lsp.get_clients({ bufnr = buf, name = "clangd" })[1]
	if client then
		local sent = client:request(
			"textDocument/switchSourceHeader",
			{ uri = vim.uri_from_bufnr(buf) },
			function(err, uri)
				vim.schedule(function()
					visit(not err and uri and uri ~= "" and vim.uri_to_fname(uri) or nil)
				end)
			end,
			buf
		)
		if sent then
			return
		end
	end
	visit()
end

function M.switch()
	open(false)
end

function M.split()
	open(true)
end

vim.api.nvim_create_autocmd("FileType", {
	group = vim.api.nvim_create_augroup("cpp_counterpart", { clear = true }),
	pattern = { "c", "cpp", "objc", "objcpp" },
	callback = function(event)
		vim.keymap.set("n", "<leader>hd", M.switch, {
			buffer = event.buf,
			desc = "Switch header/source",
		})
		vim.keymap.set("n", "<leader>hs", M.split, {
			buffer = event.buf,
			desc = "Open header/source split",
		})
	end,
})

return M
