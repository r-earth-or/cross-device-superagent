/* Login page flow: password sign-in, then forced change when the initial
   password is still pending. All state-changing calls carry the
   x-superagent-web header the center requires as a CSRF check. The session
   lives only in the HttpOnly cookie — nothing is stored in script-readable
   storage. */

import { $, rawPost } from "./dom.js";

const errorBox = $("error");
const loginForm = $("login-form", "form");
const changeForm = $("change-form", "form");
const loginHint = $("login-hint");
let currentPassword = "";

if (document.body.dataset.initialPassword === "1") {
  loginHint.textContent = "首次启动：请在中心终端日志查看随机生成的初始密码（或查看状态目录下的 initial-password.txt），登录后需立即修改密码。";
}

function showError(text: string): void {
  errorBox.textContent = text;
  errorBox.hidden = !text;
}

loginForm.addEventListener("submit", event => {
  event.preventDefault();
  void (async () => {
    showError("");
    const password = ($("password", "input")).value;
    const { status, payload } = await rawPost("/web/login", { password });
    if (status !== 200) {
      showError(status === 429 ? "尝试过于频繁，请稍后再试。" : "密码不正确。");
      return;
    }
    currentPassword = password;
    if (payload && payload.mustChangePassword) {
      loginForm.hidden = true;
      loginHint.hidden = true;
      changeForm.hidden = false;
      ($("new-password", "input")).focus();
      return;
    }
    window.location.href = "/";
  })();
});

changeForm.addEventListener("submit", event => {
  event.preventDefault();
  void (async () => {
    showError("");
    const next = ($("new-password", "input")).value;
    const confirm = ($("confirm-password", "input")).value;
    if (next !== confirm) {
      showError("两次输入的新密码不一致。");
      return;
    }
    const { status } = await rawPost("/web/password", { currentPassword, newPassword: next });
    if (status !== 200) {
      showError("修改密码失败，请重试。");
      return;
    }
    // Password change invalidates every session, so sign in again with the new password.
    const again = await rawPost("/web/login", { password: next });
    if (again.status === 200) {
      window.location.href = "/";
    } else {
      showError("密码已修改，请重新登录。");
      changeForm.hidden = true;
      loginForm.hidden = false;
      loginHint.hidden = false;
    }
  })();
});
