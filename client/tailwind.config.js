/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        pitch: "#0b1220",
        panel: "#121a2b",
        line: "#1f2b45",
        accent: "#38bdf8",
        six: "#fbbf24",
        wicket: "#f87171",
      },
    },
  },
  plugins: [],
};
