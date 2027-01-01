import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from "react";
type Theme = "light" | "dark" | "system";
const key = "davora-mock-theme";
const context = createContext<{
  theme: Theme;
  resolvedTheme: "light" | "dark";
  setTheme: (theme: Theme) => void;
} | null>(null);
export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setThemeState] = useState<Theme>(() => {
    const stored = localStorage.getItem(key);
    return stored === "light" || stored === "dark" ? stored : "system";
  });
  const [systemDark, setSystemDark] = useState(
    () => matchMedia("(prefers-color-scheme: dark)").matches,
  );
  const resolvedTheme = theme === "system" ? (systemDark ? "dark" : "light") : theme;
  useLayoutEffect(() => {
    const media = matchMedia("(prefers-color-scheme: dark)");
    const change = () => setSystemDark(media.matches);
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, []);
  useLayoutEffect(() => {
    document.documentElement.classList.toggle("dark", resolvedTheme === "dark");
    document.documentElement.style.colorScheme = resolvedTheme;
    const themeColor = document.querySelector('meta[name="theme-color"]');
    if (themeColor) {
      themeColor.setAttribute("content", resolvedTheme === "dark" ? "#0e171e" : "#f3f6f8");
    }
  }, [resolvedTheme]);
  const setTheme = (next: Theme) => {
    localStorage.setItem(key, next);
    setThemeState(next);
  };
  return <context.Provider value={{ theme, resolvedTheme, setTheme }}>{children}</context.Provider>;
}
export function useTheme() {
  const value = useContext(context);
  if (!value) throw new Error("Missing theme provider");
  return value;
}
