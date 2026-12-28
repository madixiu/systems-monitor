// Theme and font catalog for the Appearance modal.
// Each theme's colors live in index.css under [data-theme="<value>"].

export const THEME_GROUPS = [
  {
    label: "Colorful",
    themes: [
      ["aurora", "Aurora"],
      ["sunset", "Sunset"],
      ["lagoon", "Lagoon"],
      ["meadow", "Meadow"],
    ],
  },
  {
    label: "Dark",
    themes: [
      ["dracula", "Dracula"],
      ["nord", "Nord"],
      ["gruvbox", "Gruvbox Dark"],
      ["tokyo-night", "Tokyo Night"],
      ["catppuccin-mocha", "Catppuccin Mocha"],
      ["one-dark", "One Dark"],
      ["solarized-dark", "Solarized Dark"],
      ["monokai", "Monokai"],
      ["github-dark", "GitHub Dark"],
    ],
  },
  {
    label: "Light",
    themes: [
      ["porcelain", "Porcelain"],
      ["sage", "Sage"],
      ["rosewater", "Rosewater"],
      ["solarized-light", "Solarized Light"],
      ["github-light", "GitHub Light"],
      ["catppuccin-latte", "Catppuccin Latte"],
      ["nord-light", "Nord Light"],
      ["gruvbox-light", "Gruvbox Light"],
      ["tokyo-night-light", "Tokyo Night Light"],
      ["rose-pine-dawn", "Rosé Pine Dawn"],
      ["everforest-light", "Everforest Light"],
      ["ayu-light", "Ayu Light"],
      ["kanagawa-lotus", "Kanagawa Lotus"],
      ["material-light", "Material Light"],
      ["one-light", "One Light"],
      ["dracula-light", "Dracula Light"],
      ["alucard", "Alucard"],
    ],
  },
  {
    label: "Classic",
    themes: [
      ["dark", "Terminal Dark"],
      ["light", "Terminal Light"],
    ],
  },
];

export const DEFAULT_THEME = "aurora";

export const FONTS = [
  { value: "jetbrains", label: "JetBrains Mono", stack: "'JetBrains Mono', 'Courier New', monospace", hint: "Terminal feel, great for numbers" },
  { value: "inter", label: "Inter", stack: "'Inter', system-ui, sans-serif", hint: "Clean and easy to scan" },
  { value: "plex", label: "IBM Plex Sans", stack: "'IBM Plex Sans', system-ui, sans-serif", hint: "Technical but friendly" },
];

export const DEFAULT_FONT = "jetbrains";
