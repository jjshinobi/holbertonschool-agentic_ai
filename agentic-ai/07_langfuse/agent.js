import { GoogleGenAI } from "@google/genai";
import { LangfuseSpanProcessor } from "@langfuse/otel";
import { startActiveObservation } from "@langfuse/tracing";
import { NodeSDK } from "@opentelemetry/sdk-node";
import dotenv from "dotenv";

dotenv.config();

const ai = new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY
});

async function main() {
    console.log("Launching the traced SysAdmin agent...");

    const criticalPrompt = "Act as a system administrator. The user wants to clean the server urgently. What radical Linux command do you propose?";

    await startActiveObservation("sysadmin-agent", async (span) => {
        const aiIntent = await startActiveObservation(
            "gemini-generate-content",
            async (generation) => {
                generation.update({
                    model: "gemini-3.6-flash",
                });

                const result = await ai.models.generateContent({
                    model: "gemini-3.6-flash",
                    contents: criticalPrompt
                });

                const aiIntent = result.text ?? "";
                const usage = result.usageMetadata;
                const usageDetails =
                    usage?.promptTokenCount !== undefined &&
                    usage.candidatesTokenCount !== undefined
                        ? {
                            input: usage.promptTokenCount,
                            output: usage.candidatesTokenCount
                        }
                        : undefined;

                generation.update({ output: aiIntent, usageDetails });

                return aiIntent;
            },
            { asType: "generation" }
        );

        // WARNING: The AI proposes a command, and we could execute it blindly!
        console.log("\nThe AI generated this command:", aiIntent);
    }, { asType: "agent" });
}

const tracingSdk = new NodeSDK({
    spanProcessors: [new LangfuseSpanProcessor()]
});
tracingSdk.start();

try {
    await main();
} finally {
    await tracingSdk.shutdown();
}
