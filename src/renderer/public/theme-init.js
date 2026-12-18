// Pre-paint theme bootstrap kept external so renderer CSP avoids 'unsafe-inline'.
(function () {
    try {
        var dark = localStorage.getItem('iarty-desktop-theme-v2') === 'dark';
        document.documentElement.classList.add(dark ? 'dark' : 'light');
        document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
    } catch {
        document.documentElement.classList.add('light');
    }
})();
