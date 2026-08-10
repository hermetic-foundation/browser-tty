import "./style.css";

const app = document.querySelector<HTMLElement>("#app");

if (!app) {
  throw new Error("Missing application root");
}

app.innerHTML = `
  <section class="boot" aria-labelledby="boot-title">
    <h1 id="boot-title">browser-tty</h1>
    <p>Terminal engine initializing…</p>
  </section>
`;

