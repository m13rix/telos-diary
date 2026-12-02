import * as L from "./lib.mjs";

export async function run() {
  await L.withServer(async (s) => {
    /* join through the real form, exactly as a browser without JavaScript does */
    const j = await L.req(s.base, "/join", { method: "POST", form: { code: "7A-A", name: "NoJS" } });
    L.eq(j.status, 303, "t07: the join form answers with a redirect");
    const setCookie = j.headers.get("set-cookie") ?? "";
    L.check(setCookie.includes("HttpOnly") && setCookie.includes("SameSite=Strict"), "t07: the session cookie is HttpOnly and SameSite=Strict");
    const cookie = setCookie.split(";")[0];

    const page = await L.req(s.base, "/day/" + L.TODAY, { cookie });
    L.eq(page.status, 200, "t07: the day page renders for a cookie session");
    const csrf = /name='csrf' value='([^']+)'/.exec(page.text)?.[1];
    const cell = /id='c_(cel_[^']+)'/.exec(page.text)?.[1];
    L.check(!!csrf && !!cell, "t07: the page carries a CSRF token and a form action");
    L.check(page.text.includes("action='/c/" + cell + "/add'"), "t07: an add form exists in plain HTML");
    L.check(page.text.includes("/history"), "t07: history is reachable without JavaScript");

    const add = await L.req(s.base, "/c/" + cell + "/add", { method: "POST", cookie, form: { opId: L.key("nj1"), text: "no javascript needed", csrf } });
    L.eq(add.status, 303, "t07: the add form answers with a redirect (POST-redirect-GET)");
    L.check(add.location.includes("m=added"), "t07: ... and says it was saved", add.location);
    L.check(add.location.includes("#c_" + cell), "t07: ... and returns to the right card", add.location);

    const after = await L.req(s.base, "/day/" + L.TODAY, { cookie });
    L.check(after.text.includes("no javascript needed"), "t07: the line is visible in plain HTML after the form POST");

    const noCsrf = await L.req(s.base, "/c/" + cell + "/add", { method: "POST", cookie, form: { opId: L.key("nj2"), text: "csrfless" } });
    L.eq(noCsrf.status, 403, "t07: a cookie POST without the CSRF token is refused");
    const badCsrf = await L.req(s.base, "/c/" + cell + "/add", { method: "POST", cookie, form: { opId: L.key("nj3"), text: "csrfless", csrf: "0".repeat(32) } });
    L.eq(badCsrf.status, 403, "t07: a cookie POST with a wrong CSRF token is refused");
    const afterBad = await L.req(s.base, "/api/cells/" + cell, { cookie });
    L.eq(afterBad.json.cell.entries.length, 1, "t07: neither refused request changed the board");

    const viaHeader = await L.req(s.base, "/api/cells/" + cell + "/op", {
      method: "POST", cookie, headers: { "x-csrf-token": csrf },
      body: { opId: L.key("nj4"), kind: "add", text: "header csrf" },
    });
    L.eq(viaHeader.status, 201, "t07: the CSRF token in a header works for JSON with a cookie");
    const jsonNoToken = await L.req(s.base, "/api/cells/" + cell + "/op", {
      method: "POST", cookie, body: { opId: L.key("nj5"), kind: "add", text: "json content type" },
    });
    L.eq(jsonNoToken.status, 201, "t07: a JSON body with a cookie needs no token: application/json is not form-forgeable");
    const formNoToken = await L.req(s.base, "/api/cells/" + cell + "/op", {
      method: "POST", cookie, form: { opId: L.key("nj7"), kind: "add", text: "form encoded" },
    });
    L.eq(formNoToken.status, 403, "t07: the same route with a form-encoded body and no token is refused");

    const bearer = await L.join(s.base, "7A-A", "Api");
    const apiWrite = await L.req(s.base, "/api/cells/" + cell + "/op", { method: "POST", token: bearer.token, body: { opId: L.key("nj6"), kind: "add", text: "bearer" } });
    L.eq(apiWrite.status, 201, "t07: a bearer token needs no CSRF token (it is not ambient)");

    const out = await L.req(s.base, "/signout", { method: "POST", cookie, form: { csrf } });
    L.eq(out.status, 303, "t07: sign out works as a form POST");
    L.check((out.headers.get("set-cookie") ?? "").includes("Max-Age=0"), "t07: ... and clears the cookie");
    L.eq((await L.req(s.base, "/api/whoami", { cookie })).status, 401, "t07: the session is revoked on the server, so the old token is dead everywhere");
  });
}
