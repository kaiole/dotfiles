-- Monitor configuration.
-- https://wiki.hypr.land/Configuring/Basics/Monitors/

local laptop = "eDP-1"

-- Samsung C24RG50: EDID prefers 60 Hz; FreeSync for fullscreen only.
hl.monitor({
	output = "desc:Samsung Electric Company LC24RG50 HCPR708554",
	mode = "1920x1080@143.98",
	position = "auto",
	scale = 1,
	vrr = 2,
})

-- The laptop panel is on only while no other output is connected. Lid
-- close while docked is ignored by logind (HandleLidSwitchDocked).
local function sync(gone)
	local external = false
	for _, m in ipairs(hl.get_monitors({ all = true })) do
		if m.name ~= laptop and m.name ~= gone then
			external = true
		end
	end
	if external then
		hl.monitor({ output = laptop, disabled = true })
	else
		hl.monitor({
			output = laptop,
			mode = "1920x1080@59.99900",
			position = "auto",
			scale = 1,
		})
	end
end

sync()
hl.on("monitor.added", function() sync() end)
-- The removed output may still be listed while its event runs.
hl.on("monitor.removed", function(m) sync(m and m.name) end)
