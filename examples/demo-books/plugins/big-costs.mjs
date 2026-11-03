// An example plugin with a module: the five biggest costs per company. See docs/modules.md.
export default {
  name: "big-costs",
  modules: [
    {
      name: "big-costs",
      title: "Biggest costs",
      run(e) {
        const top = e.bookings.filter((b) => b.direction === "expense").sort((a, b) => b.total_cents - a.total_cents).slice(0, 5)
        return {
          messages: [],
          markdown: `# Biggest costs, ${e.config.name}\n\n${top.map((b) => `- ${b.date} ${b.counterparty}: ${(b.total_cents / 100).toFixed(2)}`).join("\n") || "No costs booked."}`,
          data: { top },
        }
      },
    },
  ],
}
