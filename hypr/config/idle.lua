-- Called by hypridle through hyprctl eval, in the compositor's Lua state.
local idle = {}
local before_blank, before_lock
local retry_output

local function last_window()
	local ws = hl.get_active_workspace()
	local w = hl.get_active_window() or (ws and ws.last_window)
	return w and w.stable_id
end

function idle.blank()
	before_blank = last_window()
	local monitor = hl.get_active_monitor()
	retry_output = monitor and monitor.name
	hl.dispatch(hl.dsp.dpms({ action = "off" }))
end

-- The Samsung sometimes disconnects on DPMS off, then comes back powered
-- on. Let the dock rules settle and retry once, never in a hotplug loop.
hl.on("monitor.added", function(m)
	if not m or m.name ~= retry_output then return end
	local name = m.name
	hl.timer(function()
		if retry_output ~= name then return end
		retry_output = nil
		hl.dispatch(hl.dsp.dpms({ action = "off" }))
	end, { type = "oneshot", timeout = 1000 })
end)

function idle.wake()
	retry_output, before_blank = nil, nil
	hl.dispatch(hl.dsp.dpms({ action = "on" }))
end

function idle.locked()
	-- Hotplug may already have cleared focus by the time the lock appears.
	before_lock = before_blank or last_window()
end

function idle.unlocked()
	-- Hyprland refocuses under the cursor, which can be over a gap or bar.
	local w = before_lock and hl.get_window("stableid:" .. before_lock)
	before_lock = nil
	local ws = hl.get_active_workspace()
	if not ws then return end
	if not w or w.workspace ~= ws or not w.visible then
		if hl.get_active_window() then return end
		w = ws.last_window
	end
	if w and w.workspace == ws and w.visible and w.accepts_input and not w.active then
		hl.dispatch(hl.dsp.focus({ window = w }))
	end
end

return idle
