return {

  {
    "mfussenegger/nvim-lint",
    opts = function(_, opts)
      -- Register custom swiftformat linter
      local lint = require("lint")

      lint.linters.swiftformat = {
        name = "swiftformat",
        cmd = "swiftformat",
        stdin = false,
        args = { "--lint", "--lenient" },
        stream = "stderr",
        ignore_exitcode = true,
        parser = function(output, bufnr)
          local diagnostics = {}
          local filepath = vim.api.nvim_buf_get_name(bufnr)

          for line in output:gmatch("[^\r\n]+") do
            -- Parse: /path/to/file.swift:12:1: warning: (ruleName) Message
            local file, lnum, col, severity, rule, message = line:match("([^:]+):(%d+):(%d+): (%w+): %((%w+)%) (.+)")

            if file and file == filepath then
              table.insert(diagnostics, {
                lnum = tonumber(lnum) - 1,
                col = tonumber(col) - 1,
                end_lnum = tonumber(lnum) - 1,
                end_col = tonumber(col),
                severity = severity == "error" and vim.diagnostic.severity.ERROR or vim.diagnostic.severity.WARN,
                message = message,
                source = "swiftformat",
                code = rule,
              })
            end
          end

          return diagnostics
        end,
      }

      -- Set linters for swift
      opts.linters_by_ft = opts.linters_by_ft or {}
      opts.linters_by_ft.swift = { "swiftlint", "swiftformat", "cspell" }

      return opts
    end,
  },
  {
    "neovim/nvim-lspconfig",
    ---@class PluginLspOpts
    opts = {
      --- //@type lspconfig.options
      servers = {
        sourcekit = {
          autostart = true,
          -- Disable SourceKit-LSP's built-in SwiftLint to avoid conflicts
          init_options = {
            swiftlint = { enabled = false },
          },
        },
      },
    },
  },
  {
    "stevearc/conform.nvim",
    opts = {
      formatters_by_ft = {
        swift = { "swiftformat" },
      },
      formatters = {
        swiftformat = {
          command = "swiftformat",
          args = { "--stdinpath", "$FILENAME" },
          stdin = true,
        },
      },
    },
  },
}
