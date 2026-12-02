"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";

/** FR-A2.1: admin creates a draft customer — no payment, property or booking. */
export function NewDraftCustomer() {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ name: "", email: "", phone: "" });
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [error, setError] = useState<{ text: string; existingCustomerId?: string } | null>(null);
  if (!open) return <button type="button" onClick={() => setOpen(true)} className="px-4 py-2 bg-teal-600 text-white rounded-lg">New customer</button>;
  return (
    <form className="bg-white p-4 rounded-lg shadow-md flex flex-wrap gap-2 items-end text-sm" onSubmit={async (e) => {
      e.preventDefault(); setError(null);
      const res = await fetch("/api/admin/portfolio/customers", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: form.name, email: form.email, phone: form.phone || null, requestId }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setError({ text: data.error ?? "Could not create customer", existingCustomerId: data.existingCustomerId }); return; }
      setRequestId(crypto.randomUUID());
      router.push(`/admin/customer-management/${data.customerId}`);
    }}>
      <label className="flex flex-col">Name<input required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className="border rounded px-2 py-1" /></label>
      <label className="flex flex-col">Email<input required type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} className="border rounded px-2 py-1" /></label>
      <label className="flex flex-col">Phone<input value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} className="border rounded px-2 py-1" /></label>
      <button type="submit" className="px-3 py-2 bg-teal-600 text-white rounded">Create draft</button>
      <button type="button" onClick={() => setOpen(false)} className="px-3 py-2 underline">Cancel</button>
      {error && <p className="w-full text-red-700">{error.text} {error.existingCustomerId && <Link className="underline" href={`/admin/customer-management/${error.existingCustomerId}`}>Open that account</Link>}</p>}
    </form>
  );
}
