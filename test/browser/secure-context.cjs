const { chromium } = require('playwright');

// Docker service DNS is HTTP, unlike deployed HTTPS; allow Web Crypto only for this test origin.
const launch = chromium.launch.bind(chromium);
chromium.launch = (options = {}) => {
  const args = [...(options.args ?? [])];
  const secureOrigin = '--unsafely-treat-insecure-origin-as-secure=http://web:5173';
  if (!args.includes(secureOrigin)) args.push(secureOrigin);
  return launch({ ...options, args });
};
