# Voz Kokoro do Leio

- `fila/`: livros que o app mandou para virar áudio (o app envia, o GitHub apaga depois de gerar).
- `livros/<id>/`: o áudio pronto (`p001.mp3`, `p002.mp3`...) e `meta.json` com o tempo de cada frase.
- `gerar.py`: o programa que usa o Kokoro (voz `af_heart` em inglês, `pf_dora` em português).
- `.github/workflows/kokoro.yml`: roda tudo sozinho no GitHub quando um livro chega na fila.
