from PIL import Image
import os
os.makedirs('proof-files', exist_ok=True)
colors=[(255,0,0,255),(0,255,0,255),(0,0,255,255)]
frames=[Image.new('RGBA',(8,8),c) for c in colors]
frames[0].save('proof-files/pillow.png', save_all=True, append_images=frames[1:], duration=100, loop=0, disposal=0, blend=0)
