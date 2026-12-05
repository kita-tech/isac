import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import { voidPlugin } from "void";
import { voidReact } from "@void/react/plugin";

export default defineConfig({
  plugins: [
    voidPlugin(),
    voidReact({ react: { compiler: true } }),
    tailwindcss(),
  ],
  resolve: {
    // shadcn/ui の部品の import（@/lib/utils など）。tsconfig.json の paths と同じ
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
});
