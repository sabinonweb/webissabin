# Neovim Cheatsheet

## The core idea: operator + motion

```
[count] operator motion      e.g.  d3w  = delete 3 words
```

Learn one new motion → it works with every operator.

## Operators (verbs)

| Key | Does |
|-----|------|
| `d` | delete (also cuts to register) |
| `c` | change = delete + enter insert mode |
| `y` | yank (copy) |
| `>` / `<` | indent / dedent |
| `=` | auto-format indent |
| `gu` / `gU` | lowercase / uppercase |
| doubled (`dd`, `cc`, `yy`, `>>`) | act on the whole line |

## Motions — moving within a line

| Key | Moves to |
|-----|----------|
| `w` / `b` / `e` | next word start / prev word start / word end |
| `W` / `B` / `E` | same, but WORDS (whitespace-separated) |
| `0` / `^` / `$` | line start / first non-blank / line end |
| `fx` / `Fx` | next / prev `x` on this line |
| `tx` / `Tx` | just before next / prev `x` |
| `;` / `,` | repeat last f/t forward / backward |

## Motions — moving across the file

| Key | Moves to |
|-----|----------|
| `gg` / `G` | top / bottom of file |
| `42G` or `:42` | line 42 |
| `}` / `{` | next / prev blank line (paragraph) |
| `%` | matching bracket `()[]{}` |
| `/text` / `?text` | search forward / backward |
| `n` / `N` | next / prev search match |
| `*` / `#` | search word under cursor forward / backward |
| `Ctrl-d` / `Ctrl-u` | half page down / up |
| `H` / `M` / `L` | top / middle / bottom of screen |
| `zz` | center screen on cursor |
| `Ctrl-o` / `Ctrl-i` | jump back / forward in jump history |
| `5j` / `5k` | 5 lines down / up (use with relative numbers) |

Tip: `:set relativenumber` makes `5j`-style jumps easy to read.

## Text objects (use after an operator)

`i` = inner, `a` = around (includes delimiters/whitespace)

| Object | Meaning |
|--------|---------|
| `iw` / `aw` | word |
| `i"` / `a"` | inside / around quotes |
| `i(` / `a(` (or `ib`) | parentheses |
| `i{` / `a{` (or `iB`) | braces |
| `it` / `at` | HTML/XML tag |
| `ip` / `ap` | paragraph |

Examples: `ciw` change word · `di"` delete inside quotes · `ya{` copy a block · `dap` delete paragraph

## Editing

| Key | Does |
|-----|------|
| `i` / `a` | insert before / after cursor |
| `I` / `A` | insert at line start / end |
| `o` / `O` | new line below / above |
| `x` | delete char |
| `r` x | replace char with x |
| `D` / `C` | delete / change to end of line |
| `J` | join line below onto this one |
| `p` / `P` | paste after / before |
| `u` / `Ctrl-r` | undo / redo |
| `.` | **repeat last change** (very powerful) |
| `~` | toggle case |
| `dd` / `3dd` | delete line / 3 lines (`p` pastes it back) |
| `cc` or `S` | clear line and enter insert mode |
| `db` | delete back to start of previous word |
| `daw` | delete word under cursor + a space |

## Insert-mode shortcuts (no need to leave insert)

| Key | Does |
|-----|------|
| `Ctrl-w` | delete previous word (like Option+Delete) |
| `Ctrl-u` | delete back to line start |
| `Ctrl-o` + cmd | run one normal-mode command, then return to insert |

## Moving lines

| Key | Does |
|-----|------|
| `ddkP` | move line up |
| `ddp` | move line down |
| `:m -2` / `:m +1` | move line up / down (Ex command) |
| `V` select, then `:m '<-2` / `:m '>+1` | move selection up / down |

Popular mapping for `init.lua`:
```lua
vim.keymap.set("v", "J", ":m '>+1<CR>gv=gv")  -- move selection down
vim.keymap.set("v", "K", ":m '<-2<CR>gv=gv")  -- move selection up
```

## Visual mode

| Key | Does |
|-----|------|
| `v` | character select |
| `V` | line select |
| `Ctrl-v` | block (column) select |
| `gv` | reselect last selection |
| `o` | jump to other end of selection |

Then apply any operator: `d`, `y`, `c`, `>`, etc.

## Search & replace

```
:s/old/new/       first match on line
:s/old/new/g      all on line
:%s/old/new/g     whole file
:%s/old/new/gc    whole file, confirm each
```

## Registers & macros

| Key | Does |
|-----|------|
| `"ay` | yank into register a |
| `"ap` | paste from register a |
| `"0p` | paste last yank (not affected by deletes) |
| `"+y` / `"+p` | system clipboard |
| `qa` … `q` | record macro into a |
| `@a` / `@@` | play macro a / repeat last macro |

## Marks

| Key | Does |
|-----|------|
| `ma` | set mark a |
| `'a` / `` `a `` | jump to mark line / exact position |
| `''` | jump back to previous position |

## Practice plan

1. Week 1: ban `hjkl` for more than 2 presses. Use `w b e f t } { / %`.
2. Week 2: text objects — `ciw`, `di"`, `ca(`, `dap`.
3. Week 3: `.` repeat and macros.
4. Run `:Tutor` inside nvim for the built-in tutorial.
