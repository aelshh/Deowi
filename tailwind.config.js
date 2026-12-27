/**
 * Tailwind CSS configuration file.
 * Extends the default theme with a custom colour palette that mirrors the reference sites.
 */
module.exports = {
  content: [
    './app/**/*.{js,ts,jsx,tsx}',
    './components/**/*.{js,ts,jsx,tsx}',
    './pages/**/*.{js,ts,jsx,tsx}',
  ],
  theme: {
    extend: {
      colors: {
        primary: '#0F62FE', // a blue from Lightspark
        secondary: '#FF6F61', // a coral from Strawberry Browser
        accent: '#7C3AED', // purple from GetFernand
        neutral: '#F4F4F5', // light gray from Evpin
      },
    },
  },
  plugins: [],
};
