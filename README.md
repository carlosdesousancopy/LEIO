# Leio — livros em voz alta

Leitor pessoal de livros em voz alta para o iPhone (app web instalável).

- Vozes naturais leves (Piper) nos cinco idiomas: tocam com a tela bloqueada e até 3×. Só as versões leves, que funcionaram no iPhone; as de alta qualidade ficaram de fora.
- Abre **PDF**, **EPUB** e **TXT**.
- Lê em voz alta com destaque da frase e da palavra, em **português (Brasil)**, **espanhol (Espanha)**, **inglês (EUA)**, **francês (França)** e **italiano**.
- Reconhece sozinho o idioma do livro pelo texto e usa uma voz desse idioma.
- Botão para **repetir a frase devagar** (seta circular com ½), bom para treinar a pronúncia. A velocidade lenta se escolhe nos Ajustes.
- Lembra onde você parou em cada livro.
- Funciona **sem internet** depois da primeira abertura. Os livros ficam guardados só no aparelho.

## Voz Kokoro (Dora e Alex em português, Heart em inglês)
O iPhone não lê o livro: o GitHub gera o áudio de um capítulo por vez, num repositório **privado** (leio-vozes), e o Leio baixa o MP3 e guarda no aparelho. Toca sem internet e com a tela bloqueada.
1. Abra o livro e toque em **Capítulos** (ou nos três pontinhos do livro). Lá embaixo fica **Voz Kokoro**.
2. Na primeira vez, cole a chave do GitHub (veja abaixo).
3. Escolha a voz e o capítulo e toque em **Gerar**. Fica pronto em alguns minutos; pode fechar o app.
4. Quando o áudio está pronto, o Leio usa a voz Kokoro nesse trecho e volta para a voz de antes onde não há áudio.

Custo: repositório privado tem 2.000 minutos grátis de GitHub por mês. Cada minuto de áudio gasta perto de meio minuto disso, por isso o Leio gera por capítulo.

A chave: no GitHub, Settings › Developer settings › Personal access tokens › Fine-grained tokens › Generate new token. Em Repository access escolha só **leio-vozes**; em Repository permissions, **Contents: Read and write** (e, se quiser ver o progresso, **Actions: Read-only**). Copie a chave e cole no Leio, em Ajustes. Ela fica guardada só no iPhone.

## Instalar no iPhone
1. Abra https://carlosdesousancopy.github.io/LEIO/ no **Safari**.
2. Toque em **Compartilhar** › **Adicionar à Tela de Início**.

## Vozes
O app usa as vozes do próprio iPhone. Para mais vozes e leitura sem internet:
**Ajustes › Acessibilidade › Conteúdo Falado › Vozes**, escolha o idioma e baixe as vozes "Aprimorada" ou "Premium".

Bibliotecas incluídas: [pdf.js](https://github.com/mozilla/pdf.js) (Apache 2.0) e [JSZip](https://github.com/Stuk/jszip) (MIT).
