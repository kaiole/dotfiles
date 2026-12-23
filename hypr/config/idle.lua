-- Called by hypridle through hyprctl eval, in the compositor's Lua state.
local idle = {}
local blank, lock

local function last_window()
	local ws = hl.get_active_workspace()
	local w = hl.get_active_window() or (ws and ws.last_window)
	return w and w.stable_id
end

local function restore(id, after_unlock)
	-- Unlock refocuses under the pointer. On an ordinary wake, never take
	-- focus back from a window the user just clicked.
	if lock or (not after_unlock and hl.get_active_window()) then return end
	local ws = hl.get_active_workspace()
	if not ws then return end
	local w = id and hl.get_window("stableid:" .. id)
	if not w or w.workspace ~= ws or not w.visible then
		if hl.get_active_window() then return end
		w = ws.last_window
		if not w and ws.windows == 1 then w = ws:get_windows()[1] end
	end
	if w and w.workspace == ws and w.visible and w.accepts_input and not w.active then
		hl.dispatch(hl.dsp.focus({ window = w }))
	end
end

function idle.blank()
	-- Hotplug can restart the normal idle timer without any user input.
	if blank then return end
	local monitor = hl.get_active_monitor()
	blank = { window = last_window(), output = monitor and monitor.name }
	hl.dispatch(hl.dsp.dpms({ action = "off" }))
end

-- The Samsung can disconnect on DPMS off. Hyprland clears keyboard focus
-- when the last output goes away. Repair it even on a second reconnect,
-- but retry power-off only once per idle period to avoid a hotplug loop.
hl.on("monitor.added", function(m)
	local cycle = blank
	if not cycle or not m or m.name ~= cycle.output then return end
	hl.timer(function()
		if blank ~= cycle then return end
		restore(cycle.window, false)
		if cycle.retried then return end
		cycle.retried = true
		hl.dispatch(hl.dsp.dpms({ action = "off" }))
	end, { type = "oneshot", timeout = 1000 })
end)

function idle.wake()
	local cycle = blank
	blank = nil
	hl.dispatch(hl.dsp.dpms({ action = "on" }))
	if not cycle or lock then return end
	restore(cycle.window, false)
	-- Input can arrive while the compositor is still on its fallback output.
	hl.timer(function()
		if not blank then restore(cycle.window, false) end
	end, { type = "oneshot", timeout = 500 })
end

function idle.locked()
	lock = { window = blank and blank.window or last_window() }
end

function idle.unlocked()
	local id = lock and lock.window
	lock = nil
	restore(id, true)
end

return idle
