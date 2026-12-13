-- The Lua side of the Neovim plugin's tests. nvim.test.ts runs `nvim -l harness.lua <cmd> <chunk>` in the test's
-- project folder. <cmd> is the JSON list that setup gets as cmd, and <chunk> is the test's Lua. The harness records
-- what the plugin notifies and opens, runs the chunk, and waits until no nb command is left running. Then it prints
-- one JSON object: the chunk's result, and the floats, signs, notifications and opened files left at the end.
local notes, opened = {}, {}
local running = 0
local ns = vim.api.nvim_create_namespace("nb")

local level_names = {}
for name, level in pairs(vim.log.levels) do
  level_names[level] = name
end

vim.notify = function(msg, level)
  table.insert(notes, { msg = msg, level = level_names[level] })
end

-- Neovim deletes its tempname() folder on exit, so the file is copied to the working folder first.
vim.ui.open = function(path)
  local copy = vim.fs.joinpath(vim.fn.getcwd(), "opened-" .. (#opened + 1) .. "-" .. vim.fs.basename(path))
  assert(vim.uv.fs_copyfile(path, copy))
  table.insert(opened, { path = path, copy = copy })
end

-- The count drops after the plugin's scheduled callback, so a command that it starts there keeps it above 0.
-- A call without a callback waits, as Neovim's check for a Python provider does, so it isn't counted.
local system = vim.system
vim.system = function(cmd, opts, on_exit)
  if on_exit == nil then
    return system(cmd, opts)
  end
  local job = system(cmd, opts, function(out)
    on_exit(out)
    vim.schedule(function()
      running = running - 1
    end)
  end)
  running = running + 1
  return job
end

local function wait(cond)
  if not vim.wait(90000, cond, 10) then
    error("timed out waiting", 2)
  end
end

local function idle()
  return running == 0
end

local function float_wins()
  return vim.tbl_filter(function(win)
    return vim.api.nvim_win_get_config(win).relative ~= ""
  end, vim.api.nvim_list_wins())
end

--- The lines of each open float.
local function floats()
  return vim.tbl_map(function(win)
    return vim.api.nvim_buf_get_lines(vim.api.nvim_win_get_buf(win), 0, -1, false)
  end, float_wins())
end

--- The current buffer's signs in the `nb` namespace, with 1-based lines.
local function signs()
  return vim.tbl_map(function(mark)
    return { line = mark[2] + 1, text = vim.trim(mark[4].sign_text), hl = mark[4].sign_hl_group }
  end, vim.api.nvim_buf_get_extmarks(0, ns, 0, -1, { details = true }))
end

--- Close the floats, put the cursor on `line`, run `command`, and wait for its nb commands. Returns the floats then.
local function at(line, command)
  for _, win in ipairs(float_wins()) do
    vim.api.nvim_win_close(win, true)
  end
  vim.api.nvim_win_set_cursor(0, { line, 0 })
  vim.cmd(command)
  wait(idle)
  return floats()
end

require("nb").setup({ cmd = vim.json.decode(arg[1]) })
local helpers = { wait = wait, idle = idle, floats = floats, signs = signs, at = at }
local chunk = assert(load(arg[2], "chunk", "t", setmetatable(helpers, { __index = _G })))
local result = chunk()
wait(idle)
local seen = { result = result == nil and vim.NIL or result, floats = floats(), signs = signs(), notes = notes, opened = opened }
io.stdout:write(vim.json.encode(seen), "\n")
