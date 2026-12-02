import assert from "node:assert/strict";
import { createServer } from "vite";
import { launchSaveCheckBrowser } from "./browser-save-test-helpers.mjs";

const server = await createServer({server:{host:"127.0.0.1",port:0,hmr:false},clearScreen:false});
await server.listen();
let browser;
try {
  browser=await launchSaveCheckBrowser();
  const page=await browser.newPage({viewport:{width:1440,height:1050}});
  const errors=[]; page.on("pageerror", err=>errors.push(err.message));
  await page.goto(server.resolvedUrls.local[0],{waitUntil:"networkidle"});
  await page.waitForFunction(()=>window.__app?.getScoreEditorState().ready);
  const numeral=await page.evaluate(async ()=>(await import("/src/smufl/smufl.ts")).GlyphCodes.tuplet0.charCodeAt(0));
  for (const counts of [[7,9],[7,7]]) {
    const inputs=counts.map((count,part)=>({part,voice:part+1,scope:"voice",measure:0,offset:"0",count}));
    const body=counts.map((n,i)=>`{(${n}}${Array(n).fill((i?"2,":"1")+(n===7?"__":"___")).join(" ")}) 0 0 0 |]`);
    const score=`.Title\nInstrument={钢琴}\nKeyAndMeters={1=C,4/4}\nAnnotations={${JSON.stringify({tupletInputs:inputs})}}\n.Voice.RH\n${body[0]}\n.Voice.LH\n${body[1]}\n`;
    const actual=await page.evaluate(text=>{
      const app=window.__app;
      app.loadText(text,null);
      return {
        groups:app.painter.score.parts.map(p=>{
          const t=p.measures[0].entries.find(e=>e.notes?.some(n=>n.tuplet))?.notes.find(n=>n.tuplet)?.tuplet;
          return [t?.scope,t?.ratioNumerator,t?.actualStart.toString(),t?.actualEnd.toString()];
        }),
        glyphs:[...document.querySelectorAll("#score-pane .tuplet-number")].map(n=>n.textContent.codePointAt(0)),
        brackets:document.querySelectorAll("#score-pane .tuplet-bracket").length,
      };
    },score);
    assert.deepEqual(actual.groups,counts.map(n=>["voice",n,"0","1"]));
    const labels=[...new Set(counts)].sort();
    assert.deepEqual(actual.glyphs.map(g=>g-numeral).sort(),labels);
    assert.equal(actual.brackets,labels.length);
  }
  assert.deepEqual(errors,[]);
  console.log("tuplet-voice-layout-check: same beat shows both 7 and 9, same-ratio 7 and 7 share one mark");
} finally {
  await browser?.close(); await server.close();
}
