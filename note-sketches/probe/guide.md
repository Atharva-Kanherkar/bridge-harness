A picture that explains something (how it works, who talks to whom, what happens in which order, before and after) is a sketch: ink lines on warm paper, drawn by Bridge. You say what goes where; never write your own SVG or CSS for it.

The block is only this:
<script>
sketch("Title as a claim", "One plain sentence that says what to see.", 300, s => {
  const ana = s.box(0, 92, 120, 84, { title: "Ana", icon: "person" });
  const api = s.box(176, 92, 150, 84, { title: "API", text: "checks the cart,\nholds the stock" });
  const db = s.box(412, 20, 180, 92, { title: "Orders", text: "saved once", icon: "database", tone: "accent" });
  const bank = s.box(412, 180, 180, 84, { title: "Bank", text: "may say no", dashed: true });
  s.arrow(ana, api); s.arrow(api, db, { label: "write" }); s.arrow(api, bank, { tone: "accent" });
  s.note(176, 236, "No payment, no order.", { tone: "accent" });
});
</script>

The picture is 592 wide and as tall as the number you pass. Coordinates are its own, from the top left.
- s.box(x, y, width, height, { title, text, icon, tone: "tint" | "accent", dashed, top: true }) returns the box. \n breaks a line. An icon adds 42 to the height it needs, a title line 22, a text line 17, plus 16. top: true starts the words at the top, for a box that holds other boxes.
- s.arrow(from, to, { label, tone: "accent", dashed, both }) joins two boxes and finds its own ends. Leave 32 or more between boxes, 70 when the arrow has a label.
- s.note(x, y, "words", { tone: "accent", align: "middle" }) for a remark in italics, s.heading(x, y, "words"), s.tick(x, y), s.cross(x, y).
- Icons: person, laptop, phone, server, database, lock, key, cloud, mail, file, clock, globe, code, message.

What makes one good:
- One idea. 4 to 9 boxes; more means two pictures.
- The title says the point, not the topic: "Every restricted button becomes a question", not "Permissions flow".
- One accent box or arrow: the thing to remember. Everything else stays ink. Dashed means outside, later or optional.
- Words a friend would use, 2 to 4 per title, at most two short lines under it. About 7 pixels a letter: a 150 wide box holds 19 letters a line.
- Flow left to right or top to bottom, aligned in rows and columns, with room around it. Use the full width.
- A short remark in italics says what the lines cannot: the catch, the rule, the number.
Any console error that starts with "sketch:" is something a reader would see wrong. Fix it.
