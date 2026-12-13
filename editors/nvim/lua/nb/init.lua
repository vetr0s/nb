-- nb in Neovim: run the cell under the cursor and read its outputs in a float, see freshness in the sign column, and
-- open a cell's figure. It talks to nb only through the `nb` CLI and its --json output, so it holds no connection and
-- knows no marker syntax: `nb status --json` gives each code cell's lines in the file.
--
-- Install: add editors/nvim to 'runtimepath', then call require("nb").setup(). It needs Neovim 0.10 or newer.
--   vim.opt.runtimepath:append("/path/to/nb/editors/nvim")
--   require("nb").setup({ cmd = { "nb" } })
--
-- :NbRun saves the buffer, runs the cell under the cursor and shows its outputs. :NbPlot opens the cell's latest
-- figure. Both refuse a buffer that differs from the file, as nb gives the file's lines. Signs mark cells that are
-- stale (◆) or ran out of order (◇). They refresh when a notebook is read or written and after :NbRun, so a run made
-- elsewhere shows after the next :write or :edit.
local M = {}

local ns = vim.api.nvim_create_namespace("nb")
local cmd = { "nb" }

local ERROR, WARN = vim.log.levels.ERROR, vim.log.levels.WARN
local NOT_FOUND = 'nb: nb was not found. Put it on your PATH, or pass its path as cmd to require("nb").setup().'
local NO_CELL = "nb: The cursor is not in a code cell. Move it into one, then try again."
local UNMATCHED =
  "nb: nb's copy of this notebook differs from the file, so the cell under the cursor is unknown. Run :write, then try again."
local DIFFERS =
  "nb: This buffer differs from the file, so the cell under the cursor is unknown. Run :write to save it, or :edit to load the file, then try again."
local SIGNS = { stale = { "◆", "NbStale" }, order = { "◇", "NbOrder" } }

--- Run nb with `args` and give its stdout to `done`. A failure that printed nothing shows its stderr as an error
--- instead. Otherwise stderr, such as a failed cell's line or a pin notice, shows as a warning.
local function nb(args, done)
  local started = pcall(vim.system, vim.list_extend(vim.list_slice(cmd), args), { text = true }, vim.schedule_wrap(function(out)
    local stderr = vim.trim(out.stderr)
    if out.code ~= 0 and out.stdout == "" then
      return vim.notify(stderr, ERROR)
    end
    if stderr ~= "" then
      vim.notify(stderr, WARN)
    end
    done(out.stdout)
  end))
  if not started then
    vim.notify(NOT_FOUND, ERROR)
  end
end

--- The objects of nb's --json output, one per line.
local function decode(stdout)
  return vim.tbl_map(function(line)
    return vim.json.decode(line, { luanil = { object = true } })
  end, vim.split(stdout, "\n", { trimempty = true }))
end

--- Ask nb for the buffer's code cells, show their freshness as signs, then give the cells to `done`.
local function status(buf, done)
  nb({ "status", vim.api.nvim_buf_get_name(buf), "--json" }, function(stdout)
    local cells = decode(stdout)
    if not vim.api.nvim_buf_is_valid(buf) then
      return
    end
    vim.api.nvim_buf_clear_namespace(buf, ns, 0, -1)
    for _, cell in ipairs(cells) do
      local sign = SIGNS[cell.freshness]
      if sign and cell.startLine then
        -- Not strict: lines may have been deleted while nb answered.
        vim.api.nvim_buf_set_extmark(buf, ns, cell.startLine - 1, 0, { sign_text = sign[1], sign_hl_group = sign[2], strict = false })
      end
    end
    if done then
      done(cells)
    end
  end)
end

--- Give `done` the number of the code cell under the cursor, or say why there is none.
local function cell_under_cursor(buf, done)
  local file = vim.api.nvim_buf_get_name(buf)
  local text = table.concat(vim.api.nvim_buf_get_lines(buf, 0, -1, false), "\n")
  -- nb's lines are the file's, so in a buffer that differs from it they can point at another cell.
  if vim.fn.filereadable(file) == 1 and table.concat(vim.fn.readfile(file), "\n") ~= text then
    return vim.notify(DIFFERS, ERROR)
  end
  local line = vim.api.nvim_win_get_cursor(0)[1]
  status(buf, function(cells)
    for _, cell in ipairs(cells) do
      if cell.startLine == nil then
        return vim.notify(UNMATCHED, ERROR)
      end
      if cell.startLine <= line and line <= cell.endLine then
        return done(tostring(cell.number))
      end
    end
    vim.notify(NO_CELL, ERROR)
  end)
end

--- The text that the float shows of an output of `nb run --json`.
local function text_of(output)
  if output.kind == "stream" then
    return output.text
  end
  if output.kind == "error" then
    return output.traceback
  end
  local plain = vim.iter(output.data):find(function(d)
    return d.mime == "text/plain"
  end)
  -- Only a figure has no text/plain: the kernel adds it to every value it shows.
  return plain and plain.text or "[figure: :NbPlot opens it]"
end

--- The float's lines: each output's text without its last empty line, or `(no output)` if no line has text.
local function shown(run)
  local lines = {}
  for _, output in ipairs(run.outputs) do
    local split = vim.split(text_of(output), "\n", { plain = true })
    if split[#split] == "" then
      table.remove(split)
    end
    vim.list_extend(lines, split)
  end
  -- The float drops empty lines at its ends, and it can't open with no line left.
  return table.concat(lines) == "" and { "(no output)" } or lines
end

--- Save the buffer, as nb runs the file, then run the cell under the cursor and show its outputs in a float.
function M.run()
  local buf = vim.api.nvim_get_current_buf()
  if vim.bo[buf].modified then
    vim.cmd("silent write")
  end
  local file = vim.api.nvim_buf_get_name(buf)
  cell_under_cursor(buf, function(number)
    nb({ "run", file, "--cell", number, "--json" }, function(stdout)
      vim.lsp.util.open_floating_preview(shown(decode(stdout)[1]), "", {})
      status(buf)
    end)
  end)
end

--- Write the latest figure of the cell under the cursor to a PNG and open it.
function M.plot()
  local buf = vim.api.nvim_get_current_buf()
  local file = vim.api.nvim_buf_get_name(buf)
  cell_under_cursor(buf, function(number)
    local png = vim.fn.tempname() .. ".png"
    nb({ "out", file, number, "--to", png }, function()
      local _, err = vim.ui.open(png)
      if err then
        vim.notify(err, ERROR)
      end
    end)
  end)
end

--- Define :NbRun, :NbPlot and the sign highlights, and refresh signs when a notebook is read or written.
--- `opts.cmd` is the command that starts nb, as a list.
function M.setup(opts)
  cmd = (opts or {}).cmd or { "nb" }
  vim.api.nvim_set_hl(0, "NbStale", { link = "DiagnosticWarn", default = true })
  vim.api.nvim_set_hl(0, "NbOrder", { link = "DiagnosticInfo", default = true })
  vim.api.nvim_create_user_command("NbRun", M.run, { desc = "Run the nb cell under the cursor" })
  vim.api.nvim_create_user_command("NbPlot", M.plot, { desc = "Open the figure of the nb cell under the cursor" })
  local group = vim.api.nvim_create_augroup("nb", { clear = true })
  vim.api.nvim_create_autocmd({ "BufReadPost", "BufWritePost" }, {
    group = group,
    pattern = "*.nb.py",
    callback = function(args)
      status(args.buf)
    end,
  })
end

return M
