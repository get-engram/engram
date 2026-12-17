import type { BenchQuery } from "./corpus.js";

// English renderings recorded from @cf/meta/m2m100-1.2b on this synthetic corpus.
// Replay these verbatim in CI, just like the vectors and relevance scores.

// Each ID after the language prefix names the corresponding case in QUERIES.
// Informal spelling, missing accents and transposed letters are intentional.
export const MULTILINGUAL_QUERIES: (BenchQuery & { language: string; translated: string })[] = [
  { id: "es-sem-mom", language: "es", scenario: "semantic", query: "¿Qué quedé en regalarle a mi mamá por su cumpleaños?", translated: "What did I give my mom for her birthday?", relevant: [["conv_mom"]] },
  { id: "es-sem-knee", language: "es", scenario: "semantic", query: "¿Qué me recomendó la fisio para que no me duela la rodilla al correr?", translated: "What did I do to prevent my knee from getting hurt while running?", relevant: [["conv_running"]] },
  { id: "es-sem-portugal", language: "es", scenario: "semantic", query: "donde me iba a hospedar en portgual", translated: "Where to stay in Portgual", relevant: [["conv_lisbon"]] },
  { id: "es-sem-tax", language: "es", scenario: "semantic", query: "¿Hasta cuándo tengo para presentar el informe anual de la empresa ante el estado?", translated: "How long do I have to submit the company’s annual report to the state?", relevant: [["conv_tax"]] },
  { id: "es-sem-systems", language: "es", scenario: "semantic", query: "Según el libro de sistemas, ¿qué cambio tendría más impacto?", translated: "According to the system book, which change would have the most impact?", relevant: [["conv_book"]] },

  { id: "pt-sem-rollback", language: "pt", scenario: "semantic", query: "Se der problema em produção, como a gente volta pra versão anterior?", translated: "If there is a production problem, how do we get back to the previous version?", relevant: [["conv_deploy"]] },
  { id: "pt-sem-mom", language: "pt", scenario: "semantic", query: "qual foi o presente que escolhi pro anivesrário da minha mãe?", translated: "What gift did I choose for my mother’s birthday?", relevant: [["conv_mom"]] },
  { id: "pt-sem-knee", language: "pt", scenario: "semantic", query: "O que a fisioterapeuta pediu pra eu mudar na corrida por causa do joelho?", translated: "What did the physiotherapist tell me to change in the race because of my knee?", relevant: [["conv_running"]] },

  { id: "fr-sem-portugal", language: "fr", scenario: "semantic", query: "C'était quoi déjà le nom de la pension que j'avais choisie au Portugal ?", translated: "What was the name of the pension I had chosen in Portugal?", relevant: [["conv_lisbon"]] },
  { id: "fr-sem-systems", language: "fr", scenario: "semantic", query: "D'après le livre sur les systèmes, quel est le levier le plus efficace ?", translated: "According to the book on systems, what is the most effective lever?", relevant: [["conv_book"]] },

  { id: "de-sem-mom", language: "de", scenario: "semantic", query: "Was wollte ich meiner Mutter noch mal zum Geburtstag schenken?", translated: "What would I give my mother for her birthday?", relevant: [["conv_mom"]] },
  { id: "de-sem-rollback", language: "de", scenario: "semantic", query: "Wie kommen wir zur vorigen Version zurück, wenn nach der Veröffentlichung etwas schiefgeht?", translated: "How do we get back to the previous version if something goes wrong after publication?", relevant: [["conv_deploy"]] },

  { id: "ja-sem-knee", language: "ja", scenario: "semantic", query: "膝の痛みで理学療法士に走り方をどう変えるように言われたっけ？", translated: "How did a physiotherapist tell you to change how you ran for pain in your knee?", relevant: [["conv_running"]] },
  { id: "ja-sem-portugal", language: "ja", scenario: "semantic", query: "ポルトガル旅行で泊まる宿の名前、何だっけ？", translated: "Where to stay on a trip to Portugal?", relevant: [["conv_lisbon"]] },

  { id: "zh-sem-mom", language: "zh", scenario: "semantic", query: "我最后决定送妈妈什么生日礼物来着？", translated: "I finally decided what birthday gift to give to my mom.", relevant: [["conv_mom"]] },
  { id: "ko-sem-systems", language: "ko", scenario: "semantic", query: "시스템에 관한 책에서 뭘 바꾸는 게 가장 효과적이라고 했지?", translated: "What is the most effective thing to change in the book about the system?", relevant: [["conv_book"]] },

  { id: "mixed-tool-seat", language: "mixed", scenario: "semantic", query: "¿En cuánto quedó el precio por seat al mes?", translated: "How much is the price per seat per month?", relevant: [["conv_pricing"]] },
  { id: "mixed-sem-rollback", language: "mixed", scenario: "semantic", query: "Si el deploy rompe producción, ¿cómo hacemos rollback?", translated: "If the deployment breaks production, how do we rollback?", relevant: [["conv_deploy"]] },

  { id: "es-none-dentist", language: "es", scenario: "no-answer", query: "¿Cuándo tengo mi próxima cita con el dentista?", translated: "When is my next appointment with the dentist?", relevant: [] },
  { id: "fr-none-guitar", language: "fr", scenario: "no-answer", query: "Quel est le nom de mon professeur de guitare ?", translated: "What is the name of my guitar teacher?", relevant: [] },
  { id: "ja-none-wifi", language: "ja", scenario: "no-answer", query: "自宅の無線ルーターのパスワードを何にしたっけ？", translated: "What did you do with your home radio router password?", relevant: [] },
];
