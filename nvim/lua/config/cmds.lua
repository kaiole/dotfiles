vim.api.nvim_create_user_command("Whitebox", function(opts)
	require("config.actions.comp_prog").create(opts.args)
end, {
	nargs = 1,
	complete = "dir",
	desc = "Create a competitive programming problem directory and main.cpp",
})
