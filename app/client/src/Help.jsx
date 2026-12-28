import { useState } from "react";

const RESIZE = `osascript -e 'tell application id "com.apple.Keynote" to set bounds of window 1 to {760, 100, 2680, 1180}'`;
const CHECK = `osascript -e 'tell application id "com.apple.Keynote" to get {name, bounds} of window 1'`;

function Command({ text }) {
  const [state, setState] = useState("Copy");
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); setState("Copied"); }
    catch { setState("Copy failed"); }
    setTimeout(() => setState("Copy"), 1500);
  };
  return (
    <div className="command">
      <pre>{text}</pre>
      <button onClick={copy}>{state}</button>
    </div>
  );
}

export default function Help() {
  return (
    <div className="help">
      <h2>How to record a video</h2>

      <section>
        <h3>1. Set the presentation window to full HD (1920x1080)</h3>
        <p>Reframed records a window at the size it has on the screen, so set the size before you record.</p>
        <ol>
          <li>In Keynote choose <b>Play › In Window</b> and start the slideshow.</li>
          <li>
            While the slideshow is playing, click its window, then run this in the terminal:
            <Command text={RESIZE} />
            <span className="muted">The numbers are left, top, right and bottom: 2680 − 760 = 1920 wide, 1180 − 100 = 1080 high. Change them together to move the window.</span>
          </li>
          <li>
            Check that the slideshow window changed. This command shows its numbers, which must give the same width and height:
            <Command text={CHECK} />
          </li>
        </ol>
        <ul>
          <li><b>Do this every time you start the slideshow.</b> Keynote has no setting for the window size and may not remember it.</li>
          <li><b>If another window changes size,</b> such as the editing window or the presenter display, the slideshow was not in front or not playing. Click it and run the command again.</li>
          <li><b>Use a standard monitor</b> larger than 1920x1080. On a Retina display, such as the MacBook's own, the numbers are points and not pixels, so the recording can have another size.</li>
          <li><b>The slide size can stay as it is</b> if it is 16:9, for example 960x540. To see it, click <b>Document</b> in the Keynote toolbar and look at <b>Slide Size</b> at the bottom of the sidebar.</li>
          <li><b>To avoid the terminal,</b> create a shortcut in the Shortcuts app with the action <b>Run AppleScript</b>. The script is the part of the first command between the single quotes.</li>
        </ul>
      </section>

      <section>
        <h3>2. Make a short test recording</h3>
        <ol>
          <li>In Reframed, record the slideshow window for about 5 seconds, with the microphone and, if you want it, the camera turned on.</li>
          <li>Reload this page. The project list on the left shows the size of each recording: it should be <b>1920x1080</b>.</li>
          <li>Extract it on the <b>Tools</b> tab, then play it in the <b>Editor</b> to check the sound and the camera. A camera that was off can't be added later.</li>
        </ol>
      </section>

      <section>
        <h3>3. Record</h3>
        <ul>
          <li>You can record in several parts and join them on the <b>Sequence</b> tab.</li>
          <li>Keep the same window size for all parts, and the camera on in all of them or in none. Otherwise they can't be joined.</li>
        </ul>
      </section>
    </div>
  );
}
