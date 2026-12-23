import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useState,
  type ReactNode,
} from "react";

export type ThemePreference = "light" | "dark" | "system";
type Theme = Exclude<ThemePreference, "system">;
const storageKey = "pulserill-theme";
const mediaQuery = "(prefers-color-scheme: dark)";

function preferenceFrom(value: string | null): ThemePreference {
  return value === "light" || value === "dark" ? value : "system";
}
function storedPreference(): ThemePreference {
  try {
    return preferenceFrom(localStorage.getItem(storageKey));
  } catch {
    // Display preferences still work when browser storage is unavailable.
    return "system";
  }
}
function resolveTheme(preference: ThemePreference, systemDark: boolean): Theme {
  return preference === "system" ? (systemDark ? "dark" : "light") : preference;
}
function applyTheme(theme: Theme) {
  const root = document.documentElement;
  root.dataset.theme = theme;
  // The phone's status bar continues the top bar, also when the theme chosen
  // here differs from the system's.
  const surface = getComputedStyle(root)
    .getPropertyValue("--pr-surface")
    .trim();
  if (surface)
    for (const meta of document.querySelectorAll<HTMLMetaElement>(
      'meta[name="theme-color"]',
    ))
      meta.content = surface;
}

// Apply the preference before React renders the first dashboard frame.
export function initializeTheme() {
  applyTheme(
    resolveTheme(storedPreference(), window.matchMedia(mediaQuery).matches),
  );
}

const ThemeContext = createContext<{
  theme: Theme;
  preference: ThemePreference;
  setPreference: (preference: ThemePreference) => void;
} | null>(null);

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [preference, setPreferenceState] = useState(storedPreference);
  const [systemDark, setSystemDark] = useState(
    () => window.matchMedia(mediaQuery).matches,
  );
  const theme = resolveTheme(preference, systemDark);

  useLayoutEffect(() => applyTheme(theme), [theme]);
  useEffect(() => {
    const media = window.matchMedia(mediaQuery);
    const onSystemChange = () => setSystemDark(media.matches);
    const onStorage = (event: StorageEvent) => {
      if (
        event.storageArea === localStorage &&
        (event.key === storageKey || event.key === null)
      )
        setPreferenceState(preferenceFrom(event.newValue));
    };
    media.addEventListener("change", onSystemChange);
    window.addEventListener("storage", onStorage);
    return () => {
      media.removeEventListener("change", onSystemChange);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  function setPreference(next: ThemePreference) {
    setPreferenceState(next);
    try {
      localStorage.setItem(storageKey, next);
    } catch {
      // Keep the in-memory selection for this session.
    }
  }

  return (
    <ThemeContext.Provider value={{ theme, preference, setPreference }}>
      {children}
    </ThemeContext.Provider>
  );
}

export function useTheme() {
  const context = useContext(ThemeContext);
  if (!context) throw new Error("ThemeProvider is required");
  return context;
}
