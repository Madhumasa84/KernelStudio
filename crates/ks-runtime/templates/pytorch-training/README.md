# PyTorch training starter

A small MLP trained on synthetic data. Runs on CPU by default and uses a GPU
automatically when one is available (`--device cuda`). Checkpoints are
written to `checkpoints/` in safetensors format when the `safetensors`
package is installed, otherwise with `torch.save`.

```bash
pip install torch            # already present on Kaggle and Colab images
python train.py --epochs 20
```

Checkpoints are excluded from workspace exports unless you select them.
