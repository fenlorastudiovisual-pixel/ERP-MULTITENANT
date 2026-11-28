"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import PasswordInput from "../../components/PasswordInput";

export default function RecoverPassword() {
  const pathname = usePathname();
  const panelPath = pathname?.startsWith("/samjuro") ? "/samjuro" : "/negocio";
  const apiPath = `${panelPath}/recuperar/api`;
  const [account, setAccount] = useState(null);
  const [error, setError] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    (async () => {
      try {
        const res = await fetch(apiPath, { credentials: "include" });
        const json = await res.json().catch(() => ({}));
        if (!res.ok) return setError(json.error || "No se pudo verificar tu correo");
        setAccount(json);
      } catch (err) {
        setError(err.message || "No se pudo verificar tu correo");
      }
    })();
  }, [apiPath]);

  async function submit(event) {
    event.preventDefault();
    setError("");
    if (password !== confirm) return setError("Las contraseñas no coinciden");
    if (password.length < 12) return setError("La contraseña debe tener al menos 12 caracteres");
    setBusy(true);
    try {
      const res = await fetch(apiPath, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) return setError(json.error || "No se pudo guardar la contraseña");
      setDone(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth-screen"><div className="auth-card">
      <span className="brand-mark">E</span>
      <h1>{done ? "Contraseña lista" : "Crear o cambiar contraseña"}</h1>
      <p className="auth-subtitle">Samjuro · acceso al ERP</p>
      {!done && <p className="auth-access-note">
        Cloudflare Access envía un PIN a tu correo al abrir esta página. Ese PIN verifica tu identidad;
        la contraseña la creas tú en el paso siguiente.
      </p>}

      {done ? (
        <>
          <p className="auth-access-note" style={{ borderColor: "#10b981" }}>
            Ya puedes entrar con tu contraseña. Las sesiones anteriores quedaron cerradas.
          </p>
          <a className="btn btn-primary" href={panelPath}>Ir al panel</a>
        </>
      ) : error && !account ? (
        <>
          <p className="auth-access-note">{error}</p>
          <p className="auth-subtitle">
            Entra desde <a href={panelPath}>el login del negocio</a> y pulsa «¿Olvidaste contraseña?».
            Si tu correo no está permitido en la política de Access, pide al administrador que lo añada.
          </p>
          <a className="btn btn-primary" href={panelPath}>Volver</a>
        </>
      ) : (
        <form onSubmit={submit} style={{ display: "grid", gap: 12, marginTop: 22, textAlign: "left" }}>
          {account && <p className="auth-subtitle" style={{ margin: 0 }}>
            Correo verificado: <b>{account.email}</b> · {account.tenant}
          </p>}
          <label className="field">Nueva contraseña
            <PasswordInput autoComplete="new-password" minLength={12}
              value={password} onChange={(e) => setPassword(e.target.value)} />
          </label>
          <label className="field">Repite la contraseña
            <PasswordInput autoComplete="new-password" minLength={12}
              value={confirm} onChange={(e) => setConfirm(e.target.value)} />
          </label>
          {error && <p className="auth-access-note">{error}</p>}
          <button className="btn btn-primary" type="submit" disabled={busy || !account}>
            {busy ? "Guardando…" : "Guardar contraseña"}
          </button>
          <a className="btn" href={panelPath} style={{ textAlign: "center" }}>Cancelar</a>
        </form>
      )}
    </div></div>
  );
}
