# Leio — livros em voz alta

Leitor pessoal de livros em voz alta para o iPhone (app web instalável).

- Vozes naturais leves (Piper) nos cinco idiomas: tocam com a tela bloqueada e até 3×. Só as versões leves, que funcionaram no iPhone; as de alta qualidade ficaram de fora.
- Abre **PDF**, **EPUB** e **TXT**.
- Lê em voz alta com destaque da frase e da palavra, em **português (Brasil)**, **espanhol (Espanha)**, **inglês (EUA)**, **francês (França)** e **italiano**.
- Reconhece sozinho o idioma do livro pelo texto e usa uma voz desse idioma.
- Botão para **repetir a frase devagar** (seta circular com ½), bom para treinar a pronúncia. A velocidade lenta se escolhe nos Ajustes.
- Lembra onde você parou em cada livro.
- Funciona **sem internet** depois da primeira abertura. Os livros ficam guardados só no aparelho.

## Voz Kokoro (português e inglês)
A mesma voz do app de inglês. O livro não é lido pelo iPhone: o GitHub gera o áudio inteiro antes, de graça, e o Leio só toca o MP3, também com a tela bloqueada.
1. Na biblioteca, toque nos três pontinhos do livro › **Gerar voz Kokoro**.
2. Na primeira vez, cole a chave do GitHub (veja abaixo).
3. Espere o áudio ficar pronto (de 10 a 40 minutos para um livro inteiro). Pode fechar o app.

A chave: no GitHub, Settings › Developer settings › Personal access tokens › Fine-grained tokens › Generate new token. Em Repository access escolha só **LEIO**; em Permissions › Repository permissions › **Contents: Read and write**. Copie a chave e cole no Leio.

Atenção: este repositório é público. O texto enviado e o áudio gerado ficam públicos no GitHub.

## Instalar no iPhone
1. Abra https://carlosdesousancopy.github.io/LEIO/ no **Safari**.
2. Toque em **Compartilhar** › **Adicionar à Tela de Início**.

## Vozes
O app usa as vozes do próprio iPhone. Para mais vozes e leitura sem internet:
**Ajustes › Acessibilidade › Conteúdo Falado › Vozes**, escolha o idioma e baixe as vozes "Aprimorada" ou "Premium".

Bibliotecas incluídas: [pdf.js](https://github.com/mozilla/pdf.js) (Apache 2.0) e [JSZip](https://github.com/Stuk/jszip) (MIT).
