window.addEventListener("error", (event) => {
  if (event instanceof ErrorEvent || (event.target instanceof HTMLScriptElement && event.target.type === "module")) {
    document.getElementById("wallet-startup")?.setAttribute("data-failed", "");
  }
}, true);
