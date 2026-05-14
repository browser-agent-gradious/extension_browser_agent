document.getElementById("open-btn").addEventListener("click", () => {
    chrome.tabs.query({ active: true, currentWindow: true }, ([tab]) => {
        chrome.sidePanel.open({ tabId: tab.id });
        window.close();
    });
});

chrome.runtime.sendMessage({ type: "GET_STATUS" }, (res) => {
    const el = document.getElementById("status");
    el.textContent = res?.connected
        ? "✅ Backend connected"
        : "❌ Backend offline — start server first";
    el.style.color = res?.connected ? "#22c55e" : "#ef4444";
});
